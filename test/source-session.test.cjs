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

  it("offers the raw record only when it carries more than SAY", () => {
    assert.deepEqual(sourceReply("SAY\n日报正文"), { text: "日报正文", record: false });
    assert.deepEqual(sourceReply("SAY\n正文\nNOTE\n内部"), { text: "正文", record: true });
    assert.equal(sourceReply("普通句子"), null);
  });

  it("projects speaker, time, reply and reminder on unbound sources only", () => {
    const reply = projectEntry({
      id: "b-src-1", kind: "source", body: "SAY\n日报", threadId: "dsh:s", verified: false,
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
  });

  it("orders entries by source time and folds steps between them", () => {
    const html = renderSourceSession([
      { id: "r2", kind: "source", body: "SAY\n第二份", projection: { speaker: "assistant", reply: "第二份", occurred_at: "2026-12-24T01:05:00.000Z" } },
      { id: "t1", kind: "source", body: reminder([{ reminder_prompt: "每日调研。" }]), projection: { speaker: "other", occurred_at: "2026-12-24T01:00:00.000Z", scheduled: { at: "2026-12-24T01:00:00.000Z", title: "每日调研", count: 1 } } },
      { id: "a1", kind: "activity", body: "来源会话 · tool/call · bash", note: "{}", projection: { occurred_at: "2026-12-24T01:01:00.000Z" } },
      { id: "a2", kind: "activity", body: "来源会话 · step/end", projection: { occurred_at: "2026-12-24T01:02:00.000Z" } },
    ], "dsh:s", escapeText, escapeAttr);
    const trigger = html.indexOf("定时任务触发 · 每日调研");
    const steps = html.indexOf("过程 · 1 次工具调用");
    const reply = html.indexOf("第二份");
    assert.ok(trigger > 0 && steps > trigger && reply > steps, html);
    assert.match(html, /data-act="thread" data-thread="dsh:s"/);
    assert.match(html, /2 条消息/);
    assert.doesNotMatch(html, /raw-record/);
  });

  it("clamps older long replies, keeps the latest open, and links only http urls", () => {
    const long = "SAY\n" + Array.from({ length: 12 }, (_, i) => "第" + i + "行").join("\n");
    const html = renderSourceSession([
      { id: "old", kind: "source", body: long, projection: { speaker: "assistant", reply: long.slice(4) } },
      { id: "new", kind: "source", body: "SAY\nx", projection: {
        speaker: "assistant",
        reply: "【每日调研】\n见 [来源](https://example.com/a?b=1&c=\"2\") 与 [坏](javascript:alert(1)) <b>",
      } },
    ], "", escapeText, escapeAttr);
    assert.match(html, /data-progress="more:old"/);
    assert.doesNotMatch(html, /data-progress="more:new"/);
    assert.match(html, /<strong class="source-title">【每日调研】<\/strong>/);
    assert.match(html, /<a href="https:\/\/example\.com\/a\?b=1&amp;c=&quot;2&quot;" target="_blank" rel="noopener noreferrer">来源<\/a>/);
    assert.doesNotMatch(html, /href="javascript/);
    assert.match(html, /&lt;b&gt;/);
    assert.doesNotMatch(html, /打开原会话/);
  });
});
