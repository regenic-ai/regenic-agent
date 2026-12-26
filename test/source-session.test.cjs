const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { scheduledPrompt, sourceReply } = require("../dist/source-face");
const { projectEntry } = require("../dist/projection");
const { renderSourceSession } = require("../dist/source-session");

const escapeText = (value) => String(value ?? "").replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[char]));
const escapeAttr = (value) => escapeText(value).replace(/"/g, "&quot;");

function reminder(items) {
  return "[SCHEDULE REMINDER BATCH]\nThis is a scheduled message from the user\nreminders_json: " + JSON.stringify(items);
}

describe("source session", () => {
  it("reads a fired reminder without its parenthetical", () => {
    const seen = scheduledPrompt(reminder([{
      schedule_id: "s1",
      occurrence_at: "2026-12-20T01:00:00.000Z",
      reminder_prompt: "每天为 regenic 做一次优化思路调研（这是作者授权的例行任务）。\n\n背景：很长的说明",
    }]));
    assert.deepEqual(seen, { at: "2026-12-20T01:00:00.000Z", title: "每天为 regenic 做一次优化思路调研", count: 1 });
  });

  it("keeps a reminder with unreadable occurrences and ignores ordinary text", () => {
    assert.deepEqual(scheduledPrompt("[SCHEDULE REMINDER BATCH]\nreminders_json: [oops"), { at: null, title: "定时任务", count: 1 });
    assert.equal(scheduledPrompt("请看 [SCHEDULE REMINDER BATCH] 这段"), null);
    assert.equal(scheduledPrompt("每天提醒我"), null);
  });

  it("shows the source line as written", () => {
    assert.deepEqual(sourceReply("日报正文"), { text: "日报正文", record: false });
    assert.deepEqual(sourceReply("SAY\n正文\nNOTE\n内部"), { text: "SAY\n正文\nNOTE\n内部", record: false });
    assert.deepEqual(sourceReply("普通句子"), { text: "普通句子", record: false });
  });

  it("projects speaker, time, reply and reminder on unbound sources only", () => {
    const reply = projectEntry({
      id: "b-src-1", kind: "source", body: "日报", threadId: "dsh:s", verified: false,
      speaker: "assistant", occurredAt: "2026-12-24T01:00:00.000Z",
    });
    assert.equal(reply.association, "unbound");
    assert.equal(reply.speaker, "assistant");
    assert.equal(reply.reply, "日报");
    assert.equal(reply.reply_record, undefined);
    assert.equal(reply.occurred_at, "2026-12-24T01:00:00.000Z");
    const trigger = projectEntry({
      id: "b-src-2", kind: "source", body: reminder([{ reminder_prompt: "每日调研。" }]), threadId: "dsh:s",
      verified: false, speaker: "other",
    });
    assert.equal(trigger.speaker, "other");
    assert.equal(trigger.scheduled.title, "每日调研");
    const bound = projectEntry({
      id: "b-src-3", kind: "source", body: "", threadId: "dsh:s", verified: true, record: true,
      speaker: "assistant", occurredAt: "2026-12-24T01:00:00.000Z",
    });
    assert.equal(bound.display, "record");
    assert.equal(bound.speaker, undefined);
    assert.equal(bound.occurred_at, undefined);
    const tool = projectEntry({
      id: "b-act-1", kind: "activity", body: "来源会话 · tool/call · bash", threadId: "dsh:s",
      verified: false, nativeType: "tool/call", occurredAt: "2026-12-24T01:00:00.000Z",
    });
    assert.equal(tool.native_type, "tool/call");
    const ended = projectEntry({
      id: "b-st-1", kind: "activity", body: "来源会话已结束", threadId: "dsh:s",
      verified: false, nativeType: "turn/end", turnState: "ended", turnOk: true,
    });
    assert.equal(ended.entry_kind, "status");
    assert.equal(ended.turn_state, "ended");
    assert.equal(ended.association, "unbound");
  });

  const at = (minutes) => new Date(Date.parse("2026-12-24T01:00:00.000Z") + minutes * 60000).toISOString();
  const trigger = (id, minutes) => ({
    id, kind: "source", body: reminder([{ reminder_prompt: "每日调研。" }]),
    projection: { speaker: "other", occurred_at: at(minutes), scheduled: { at: at(minutes), title: "每日调研", count: 1 } },
  });
  const step = (id, minutes, label, native) => ({
    id, kind: "activity", body: "来源会话 · " + label,
    projection: { occurred_at: at(minutes), native_type: native || String(label).split(" · ")[0] },
  });
  const status = (id, minutes, turn) => ({
    id: "b-st-" + id, kind: "activity", body: turn === "ended" ? "来源会话已结束" : "来源会话进行中",
    projection: { entry_kind: "status", occurred_at: at(minutes), turn_state: turn, native_type: turn === "ended" ? "turn/end" : "turn/start" },
  });
  const report = (id, minutes, text) => ({ id, kind: "source", body: "" + text, projection: { speaker: "assistant", reply: text, occurred_at: at(minutes) } });
  const runsOf = (html) => [...html.matchAll(/<details class="source-run is-(\w+)" data-progress="([^"]+)"( open)?>/g)]
    .map((match) => ({ state: match[1], key: match[2], open: !!match[3] }));

  it("groups a reminder, its steps and its report into one run in source order", () => {
    const html = renderSourceSession([
      report("r1", 3, "【每日调研 · 12/24】\n结论：先做预览\n1. 细节"),
      step("a0", -0.01, "step/start"),
      trigger("t1", 0),
      step("a1", 1, "tool/call · bash", "tool/call"),
      step("a2", 2, "step/end"),
      step("a3", 2.1, "permission/preset", "permission/preset"),
    ], "dsh:s", escapeText, escapeAttr);
    assert.deepEqual(runsOf(html), [{ state: "done", key: "run:t1", open: true }]);
    assert.match(html, /<span class="run-title">每日调研 · 12\/24<\/span>/);
    assert.match(html, /1 次工具调用/);
    assert.doesNotMatch(html, /用时/);
    assert.match(html, /<span class="run-preview">结论：先做预览 1\. 细节<\/span>/);
    assert.match(html, /data-heading="【每日调研 · 12\/24】"><div class="source-text">结论/);
    assert.match(html, /另有 3 条底层记录/);
    assert.doesNotMatch(html, /permission\/preset/);
    assert.match(html, /data-act="copy-source"/);
    assert.match(html, /1 组来源记录/);
    assert.doesNotMatch(html, /raw-record" data-progress="r1"/);
  });

  it("does not infer execution status from the age of unbound source records", () => {
    const events = [
      trigger("t1", 0), step("a1", 1, "llm/retry"), step("a2", 2, "llm/retry"),
      report("r2", 24 * 60 + 2, "【每日调研 · 12/25】\n结论：补一份"),
      trigger("t3", 48 * 60), step("a3", 48 * 60 + 1, "tool/call · web_fetch", "tool/call"),
    ];
    const later = renderSourceSession(events, "dsh:s", escapeText, escapeAttr);
    assert.deepEqual(runsOf(later).map((run) => run.state), ["quiet", "done", "quiet"]);
    assert.deepEqual(runsOf(later).map((run) => run.open), [false, true, true]);
    assert.match(later, /模型重试 2 次/);
    assert.match(later, /1 次工具调用/);
    assert.match(later, /3 组来源记录/);
    assert.match(later, /没有可显示的回答。/);
    assert.doesNotMatch(later, /正在执行|没有产出报告|用时|尚无/);
  });

  it("counts Cursor tool native types and ignores tool words in narration", () => {
    const html = renderSourceSession([
      trigger("t1", 0),
      step("a1", 1, "toolCall · Read", "toolCall"),
      step("a2", 2, "tool_call · Write", "tool_call"),
      step("a3", 3, "tool · Bash", "tool"),
      step("a4", 4, "message/delta · 接下来调用 toolCall 读取文件", "message/delta"),
    ], "dsh:s", escapeText, escapeAttr);
    assert.match(html, /3 次工具调用/);
    assert.doesNotMatch(html, /4 次工具调用/);
  });

  it("shows source turn boundaries copied from thread status", () => {
    const html = renderSourceSession([
      status("s1", 0, "open"),
      step("a1", 1, "tool/call · bash", "tool/call"),
      status("s2", 2, "ended"),
    ], "dsh:s", escapeText, escapeAttr);
    assert.match(html, /来源会话已结束/);
    assert.match(html, /1 次工具调用/);
    assert.doesNotMatch(html, /正在执行|没有产出报告|用时/);
    const live = renderSourceSession([
      status("s3", 3, "open"),
      step("a2", 4, "toolCall · Read", "toolCall"),
    ], "dsh:s", escapeText, escapeAttr);
    assert.match(live, /来源会话进行中/);
    assert.deepEqual(runsOf(live).map((run) => run.state), ["open"]);
  });

  it("folds interim narration into the steps of a run that has a report", () => {
    const html = renderSourceSession([
      trigger("t1", 0),
      { id: "n1", kind: "source", body: "Next I'll search the docs.", projection: { speaker: "assistant", occurred_at: at(1) } },
      report("r1", 2, "【每日调研】\n结论"),
    ], "", escapeText, escapeAttr);
    assert.equal(runsOf(html).length, 1);
    assert.match(html, /<div class="activity-fact">说明 · Next I'll search the docs\.<\/div>/);
    assert.doesNotMatch(html, /source-reply"><div class="source-text">Next/);
    assert.doesNotMatch(html, /打开原会话/);
  });

  it("links only http urls and escapes the rest", () => {
    const html = renderSourceSession([
      { id: "new", kind: "source", body: "x", projection: {
        speaker: "assistant",
        reply: "见 [来源](https://example.com/a?b=1&c=\"2\") 与 [坏](javascript:alert(1)) <b>",
      } },
    ], "", escapeText, escapeAttr);
    assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=&quot;2&quot;" target="_blank" rel="noopener noreferrer">来源<\/a>/);
    assert.doesNotMatch(html, /href="javascript/);
    assert.match(html, /&lt;b&gt;/);
  });
});
