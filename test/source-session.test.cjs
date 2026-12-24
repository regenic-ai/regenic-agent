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
  });

  const at = (minutes) => new Date(Date.parse("2026-12-24T01:00:00.000Z") + minutes * 60000).toISOString();
  const trigger = (id, minutes) => ({
    id, kind: "source", body: reminder([{ reminder_prompt: "每日调研。" }]),
    projection: { speaker: "other", occurred_at: at(minutes), scheduled: { at: at(minutes), title: "每日调研", count: 1 } },
  });
  const step = (id, minutes, label) => ({ id, kind: "activity", body: "来源会话 · " + label, projection: { occurred_at: at(minutes) } });
  const report = (id, minutes, text) => ({ id, kind: "source", body: "" + text, projection: { speaker: "assistant", reply: text, occurred_at: at(minutes) } });
  const runsOf = (html) => [...html.matchAll(/<details class="source-run is-(\w+)" data-progress="([^"]+)"( open)?>/g)]
    .map((match) => ({ state: match[1], key: match[2], open: !!match[3] }));

  it("groups a reminder, its steps and its report into one run in source order", () => {
    const html = renderSourceSession([
      report("r1", 3, "【每日调研 · 12/24】\n结论：先做预览\n1. 细节"),
      step("a0", -0.01, "step/start"),
      trigger("t1", 0),
      step("a1", 1, "tool/call · bash"),
      step("a2", 2, "step/end"),
    ], "dsh:s", escapeText, escapeAttr, Date.parse(at(60)));
    assert.deepEqual(runsOf(html), [{ state: "done", key: "run:t1", open: true }]);
    assert.match(html, /<span class="run-title">每日调研 · 12\/24<\/span>/);
    assert.match(html, /1 次工具调用 · 用时 3 分钟/);
    assert.match(html, /<span class="run-preview">结论：先做预览 1\. 细节<\/span>/);
    assert.match(html, /data-heading="【每日调研 · 12\/24】"><div class="source-text">结论/);
    assert.match(html, /另有 2 条底层记录/);
    assert.match(html, /data-act="copy-source"/);
    assert.match(html, /1 次执行/);
    assert.doesNotMatch(html, /raw-record" data-progress="r1"/);
  });

  it("marks a finished reminder without a report and keeps an active one running", () => {
    const events = [
      trigger("t1", 0), step("a1", 1, "llm/retry"), step("a2", 2, "llm/retry"),
      report("r2", 24 * 60 + 2, "【每日调研 · 12/25】\n结论：补一份"),
      trigger("t3", 48 * 60), step("a3", 48 * 60 + 1, "tool/call · web_fetch"),
    ];
    const later = renderSourceSession(events, "dsh:s", escapeText, escapeAttr, Date.parse(at(48 * 60 + 5)));
    assert.deepEqual(runsOf(later).map((run) => run.state), ["missing", "done", "running"]);
    assert.deepEqual(runsOf(later).map((run) => run.open), [false, true, true]);
    assert.match(later, /没有产出报告 · 模型重试 2 次 · 用时 2 分钟/);
    assert.match(later, /打开原会话查看/);
    assert.match(later, /正在执行 · 1 次工具调用/);
    assert.match(later, /3 次执行 · 1 次没有产出报告/);
    const stale = renderSourceSession(events, "dsh:s", escapeText, escapeAttr, Date.parse(at(52 * 60)));
    assert.deepEqual(runsOf(stale).map((run) => run.state), ["missing", "done", "missing"]);
    assert.match(stale, /3 次执行 · 2 次没有产出报告/);
  });

  it("folds interim narration into the steps of a run that has a report", () => {
    const html = renderSourceSession([
      trigger("t1", 0),
      { id: "n1", kind: "source", body: "Next I'll search the docs.", projection: { speaker: "assistant", occurred_at: at(1) } },
      report("r1", 2, "【每日调研】\n结论"),
    ], "", escapeText, escapeAttr, Date.parse(at(10)));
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
