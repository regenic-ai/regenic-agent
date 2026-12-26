/**
 * How a source step reads in a fold. `quiet` is executor bookkeeping,
 * `thought` is reasoning text, and `step` is real work such as a tool call.
 * Unknown types are work, so a new connector type stays visible.
 * Self-contained so the page can inline it next to `renderSourceSession`.
 */
export function stepKind(native: string): "quiet" | "thought" | "step" {
  const value = String(native || "");
  if (/^(?:thinking(?:Message)?|reasoning)$/i.test(value)) return "thought";
  if (/(?:step\/(?:start|end)|delivery-accepted|job\/(?:registered|settled)|retry-started|assistant\/attempt)$/i.test(value)) return "quiet";
  if (/^(?:permission\/preset|sandbox\/mode|approval\/policy|agent\/inbox\/spliced|system\/message|user\/message|request\/header|request\/context|session\/title(?:-llm-request)?|assistant\/message)$/i.test(value)) return "quiet";
  return "step";
}

/**
 * Browser-side view of one source session that holds unbound entries.
 * Entries are grouped into runs: an optional fired reminder, the steps, and
 * the replies. Keep this function self-contained so the page can inline it.
 */
export function renderSourceSession(
  bubbles: Array<{
    id: string;
    kind: string;
    body: string;
    note?: string | null;
    projection?: {
      speaker?: string;
      occurred_at?: string;
      reply?: string;
      reply_record?: boolean;
      fold_note?: boolean;
      scheduled?: { at?: string | null; title?: string; count?: number };
      entry_kind?: string;
      native_type?: string;
      turn_state?: "open" | "ended";
    } | null;
  }>,
  threadId: string,
  escapeText: (value: unknown) => string,
  escapeAttr: (value: unknown) => string,
  format?: (text: string) => string,
): string {
  type Entry = (typeof bubbles)[number];
  type Run = { trigger: Entry | null; steps: Entry[]; replies: Entry[]; notes: Entry[]; others: Entry[]; statuses: Entry[]; start: number | null; end: number | null };
  const TRIGGER_JOIN = 5 * 60000;
  const REPLY_GAP = 30 * 60000;
  const IDLE_GAP = 3 * 60 * 60000;
  const when = (entry: Entry) => {
    const time = Date.parse(String((entry.projection && entry.projection.occurred_at) || ""));
    return Number.isFinite(time) ? time : null;
  };
  const stamp = (time: number | null) => {
    if (time === null) return "";
    const date = new Date(time);
    const pad = (n: number) => (n < 10 ? "0" : "") + n;
    return (date.getMonth() + 1) + "月" + date.getDate() + "日 " + pad(date.getHours()) + ":" + pad(date.getMinutes());
  };
  const rich = (value: string) => format ? format(value) : basic(value);
  const basic = (value: string) => {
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
  const plain = (value: string) => value.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, "$1").replace(/\*\*([^*\n]+)\*\*/g, "$1");
  const replyText = (entry: Entry) => (entry.projection && entry.projection.reply) || entry.body;
  const heading = (text: string) => {
    const first = text.split("\n").map((line) => line.trim()).find((line) => line.length > 0) || "";
    const match = /^【([^】]+)】$/.exec(first);
    return match ? match[1]! : "";
  };
  const preview = (text: string) => {
    const lines = text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
    if (lines.length && /^【[^】]+】$/.test(lines[0]!)) lines.shift();
    return plain(lines.slice(0, 2).join(" "));
  };
  const rawRecord = (id: string, raw: string, label: string) =>
    '<details class="raw-record" data-progress="' + escapeAttr(id) + '"><summary>' + label + "</summary><pre>"
    + escapeText(raw) + "</pre></details>";
  const nativeOf = (entry: Entry) => {
    const named = entry.projection && entry.projection.native_type ? String(entry.projection.native_type) : "";
    if (named) return named;
    const text = entry.body.indexOf("来源会话 · ") === 0 ? entry.body.slice("来源会话 · ".length) : entry.body;
    return text.split(" · ")[0] || "";
  };
  const isTool = (entry: Entry) => /^(?:tool[/_]?call|tool)$/i.test(nativeOf(entry));
  const isRetry = (entry: Entry) => nativeOf(entry) === "llm/retry";
  const isNoise = (entry: Entry) => stepKind(nativeOf(entry)) !== "step";
  const turnOf = (entry: Entry) => entry.projection && (entry.projection.turn_state === "open" || entry.projection.turn_state === "ended")
    ? entry.projection.turn_state
    : "";

  const ordered = bubbles
    .map((entry, index) => ({ entry, index, at: when(entry) }))
    .sort((a, b) => (a.at !== null && b.at !== null && a.at !== b.at ? a.at - b.at : a.index - b.index))
    .map((item) => item.entry);

  const runs: Run[] = [];
  const fresh = (): Run => ({ trigger: null, steps: [], replies: [], notes: [], others: [], statuses: [], start: null, end: null });
  let run = fresh();
  const touch = (entry: Entry) => {
    const time = when(entry);
    if (time === null) return;
    if (run.start === null || time < run.start) run.start = time;
    if (run.end === null || time > run.end) run.end = time;
  };
  const begin = () => {
    if (run.trigger || run.steps.length || run.replies.length || run.notes.length || run.others.length || run.statuses.length) runs.push(run);
    run = fresh();
  };
  const idle = (entry: Entry) => {
    const time = when(entry);
    return run.end !== null && time !== null && time - run.end > IDLE_GAP;
  };
  for (const entry of ordered) {
    const projection = entry.projection || {};
    if (idle(entry)) begin();
    if (projection.entry_kind === "status" || entry.id.indexOf("b-st-") === 0) {
      const turn = turnOf(entry);
      if (turn === "open" && (run.replies.length || run.statuses.some((item) => turnOf(item) === "ended"))) begin();
      run.statuses.push(entry);
      touch(entry);
      if (turn === "ended") begin();
      continue;
    }
    if (entry.kind === "activity") {
      if (run.replies.length && nativeOf(entry) === "user/message") begin();
      run.steps.push(entry);
      touch(entry);
      continue;
    }
    if (!entry.body) continue;
    if (projection.scheduled) {
      const time = when(entry);
      const joins = !run.trigger && !run.replies.length && run.start !== null && time !== null && time - run.start <= TRIGGER_JOIN;
      if (!joins) begin();
      run.trigger = entry;
      touch(entry);
      continue;
    }
    if (projection.speaker === "assistant") {
      const time = when(entry);
      if (run.replies.length && run.end !== null && time !== null && time - run.end > REPLY_GAP) begin();
      run.replies.push(entry);
    } else {
      run.others.push(entry);
    }
    touch(entry);
  }
  begin();

  for (const item of runs) {
    const shaped = item.replies.filter((entry) => entry.projection && entry.projection.reply);
    if (!shaped.length) continue;
    item.notes.push(...item.replies.filter((entry) => !(entry.projection && entry.projection.reply)));
    item.replies = shaped;
  }

  let lastReplied = -1;
  runs.forEach((item, index) => { if (item.replies.length) lastReplied = index; });

  const html = runs.map((item, index) => {
    const latest = index === runs.length - 1;
    const lastTurn = item.statuses.length ? turnOf(item.statuses[item.statuses.length - 1]!) : "";
    const state = item.replies.length ? "done" : lastTurn === "open" ? "open" : lastTurn === "ended" ? "ended" : "quiet";
    const tools = item.steps.filter(isTool).length;
    const retries = item.steps.filter(isRetry).length;
    const lastReply = item.replies.length ? replyText(item.replies[item.replies.length - 1]!) : "";
    const scheduled = item.trigger && item.trigger.projection ? item.trigger.projection.scheduled : null;
    const lead = lastReply || (item.others.length ? item.others[item.others.length - 1]!.body : "");
    const named = heading(lead)
      || (scheduled && scheduled.title ? String(scheduled.title) + (scheduled.count && scheduled.count > 1 ? " 等 " + scheduled.count + " 项" : "") : "");
    const firstLine = plain(lead.split("\n").map((line) => line.trim()).find((line) => line.length > 0) || "");
    const title = named || firstLine || "来源记录";
    const meta = [
      lastTurn === "open" ? "来源会话进行中" : lastTurn === "ended" ? "来源会话已结束" : "",
      retries ? "模型重试 " + retries + " 次" : "",
      tools ? tools + " 次工具调用" : "",
    ].filter(Boolean).join(" · ");
    const time = stamp(item.trigger ? when(item.trigger) : item.start);
    const rest = named ? preview(lead) : plain(lead.split("\n").map((line) => line.trim()).filter((line) => line.length > 0).slice(1, 3).join(" "));
    const glance = rest;
    const open = latest || index === lastReplied;
    const key = "run:" + ((item.trigger || item.replies[0] || item.others[0] || item.notes[0] || item.steps[0] || item.statuses[0]) as Entry).id;

    const replies = item.replies.map((entry) => {
      const raw = entry.projection && entry.projection.reply && entry.projection.reply_record ? entry.body : "";
      const text = replyText(entry);
      const lifted = !!heading(text) && heading(text) === title;
      const shown = lifted ? text.replace(/^\s*【[^】]+】[ \t]*\n?/, "") : text;
      return '<article class="source-reply"' + (lifted ? ' data-heading="' + escapeAttr("【" + title + "】") + '"' : "") + '><div class="source-text">' + rich(shown) + "</div>"
        + '<div class="reply-actions"><button class="quiet" data-act="copy-source" type="button">复制</button></div>'
        + (raw ? rawRecord(entry.id, raw, "原始记录") : "") + "</article>";
    }).join("");
    const others = item.others.map((entry) => {
      const raw = entry.projection && entry.projection.fold_note ? String(entry.note || "") : "";
      return '<div class="source-quote"><div class="source-text">' + rich(entry.body) + "</div>"
        + (raw ? rawRecord(entry.id, raw, "原始记录") : "") + "</div>";
    }).join("");
    const lines = [
      ...item.notes.map((entry) => '<div class="activity-fact">说明 · ' + escapeText(plain(entry.body)) + "</div>"),
      ...item.steps.filter((entry) => !isNoise(entry)).map((entry) => {
        const text = entry.body.indexOf("来源会话 · ") === 0 ? entry.body.slice("来源会话 · ".length) : entry.body;
        return entry.note
          ? '<div class="activity-fact"><details data-progress="' + escapeAttr(entry.id) + '"><summary>' + escapeText(text) + "</summary><pre>" + escapeText(entry.note) + "</pre></details></div>"
          : '<div class="activity-fact">' + escapeText(text) + "</div>";
      }),
    ];
    const hidden = item.steps.filter(isNoise).length;
    const process = lines.length || hidden
      ? '<details class="activity-progress source-steps" data-progress="' + escapeAttr("steps:" + key) + '"><summary>过程'
        + (tools ? " · " + tools + " 次工具调用" : "") + "</summary>" + lines.join("")
        + (hidden ? '<div class="activity-fact is-hidden-count">另有 ' + hidden + " 条底层记录</div>" : "") + "</details>"
      : "";
    const prompt = item.trigger ? rawRecord("prompt:" + item.trigger.id, item.trigger.body, "定时提示词") : "";
    const empty = !item.replies.length && !item.others.length
      ? '<div class="run-empty">没有可显示的回答。</div>'
      : "";
    return '<details class="source-run is-' + state + '" data-progress="' + escapeAttr(key) + '"' + (open ? " open" : "") + ">"
      + '<summary class="run-head"><span class="run-dot" aria-hidden="true"></span><span class="run-main">'
      + '<span class="run-line">' + (item.trigger ? '<span class="trigger-icon" aria-label="定时任务"></span>' : "")
      + '<span class="run-title">' + escapeText(title) + "</span>"
      + (time ? '<time class="source-time">' + escapeText(time) + "</time>" : "") + "</span>"
      + (meta ? '<span class="run-meta">' + escapeText(meta) + "</span>" : "")
      + (glance ? '<span class="run-preview">' + escapeText(glance) + "</span>" : "")
      + "</span></summary>"
      + '<div class="run-body">' + replies + others + empty + process + prompt + "</div></details>";
  }).join("");

  const count = runs.length;
  const latestAt = runs.length ? runs[runs.length - 1]!.start : null;
  const hint = [
    count ? count + " 组来源记录" : "",
    latestAt !== null ? "最近 " + stamp(latestAt) : "",
  ].filter(Boolean).join(" · ");
  const openThread = threadId
    ? '<button class="quiet source-open" data-act="thread" data-thread="' + escapeAttr(threadId) + '" type="button">打开原会话</button>'
    : "";
  return '<section class="source-trail source-section" data-association="unbound">'
    + '<div class="source-head"><div><div class="source-label">来源会话记录</div>'
    + (hint ? '<div class="source-hint">' + escapeText(hint) + "</div>" : "") + "</div>"
    + openThread + "</div>"
    + '<div class="source-timeline">' + html + "</div></section>";
}
