const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { parseAgentText, composeInstruction, recentConversationContext } = require("../dist/protocol");

describe("agent text protocol", () => {
  it("shows an inline SAY without interpreting its payload as a command", () => {
    assert.deepEqual(parseAgentText("SAY 已连接。"), [{ type: "say", text: "已连接。" }]);
    assert.deepEqual(parseAgentText("SAY TASK 示例"), [{ type: "say", text: "TASK 示例" }]);
  });

  it("keeps a plain reply as one say", () => {
    assert.deepEqual(parseAgentText("  好的，我看一下。  "), [
      { type: "say", text: "好的，我看一下。" },
    ]);
  });

  it("keeps directive words inside fenced code and quotes", () => {
    const fenced = ["示例代码", "```", "NOTE", "内容", "```"].join("\n");
    assert.deepEqual(parseAgentText(fenced), [{ type: "say", text: fenced }]);
    const quoted = ["> NOTE", "> 引用里的指令", "这段说明还在。"].join("\n");
    assert.deepEqual(parseAgentText(quoted), [{ type: "say", text: quoted }]);
    const explained = "协议说明：单独一行的 SAY 才是给用户看的回复，NOTE 只是内部记录。";
    assert.deepEqual(parseAgentText(explained), [{ type: "say", text: explained }]);
    assert.deepEqual(parseAgentText(["SAY", "看这段", "```", "NOTE", "内容", "```", "NOTE", "内部记录"].join("\n")), [
      { type: "say", text: ["看这段", "```", "NOTE", "内容", "```"].join("\n") },
      { type: "note", text: "内部记录" },
    ]);
    const nested = ["~~~~markdown", "~~~", "REMEMBER rule", "仅供示例", "~~~", "~~~~"].join("\n");
    assert.deepEqual(parseAgentText(nested), [{ type: "say", text: nested }]);
    const ticks = ["````", "```", "NOTE", "内容", "```", "````"].join("\n");
    assert.deepEqual(parseAgentText(ticks), [{ type: "say", text: ticks }]);
    const quotedRemember = ["> REMEMBER rule", "> 仅供示例", "说明还在。"].join("\n");
    assert.deepEqual(parseAgentText(quotedRemember), [{ type: "say", text: quotedRemember }]);
    const indented = ["示例代码：", "", "    REMEMBER rule", "    仅供示例"].join("\n");
    assert.deepEqual(parseAgentText(indented), [{ type: "say", text: indented }]);
    const listed = ["- 示例代码：", "", "    REMEMBER rule", "    仅供示例"].join("\n");
    assert.deepEqual(parseAgentText(listed), [{ type: "say", text: listed }]);
    const tabbed = ["示例代码：", "\tREMEMBER rule", "\t仅供示例"].join("\n");
    assert.deepEqual(parseAgentText(tabbed), [{ type: "say", text: tabbed }]);
    const mixed = ["示例代码：", "", " \tREMEMBER rule", "    测试"].join("\n");
    assert.deepEqual(parseAgentText(mixed), [{ type: "say", text: mixed }]);
    const indentedClose = ["示例", "~~~", "    ~~~", "REMEMBER rule", "测试", "~~~"].join("\n");
    assert.deepEqual(parseAgentText(indentedClose), [{ type: "say", text: indentedClose }]);
    assert.deepEqual(parseAgentText("   REMEMBER rule\n仍要记住"), [
      { type: "remember", kind: "rule", text: "仍要记住" },
    ]);
    assert.deepEqual(parseAgentText(["```", "NOTE", "内容", "``````", "NOTE", "外面"].join("\n")), [
      { type: "say", text: ["```", "NOTE", "内容", "``````"].join("\n") },
      { type: "note", text: "外面" },
    ]);
  });

  it("keeps ordinary replies containing a NOTE heading", () => {
    const reply = "这里是优化建议。\n\nNOTE 读取了相关文档\n- 补充说明";
    assert.deepEqual(parseAgentText(reply), [{ type: "say", text: reply }]);
    assert.deepEqual(parseAgentText("NOTE 这是一段普通说明"), [{ type: "say", text: "NOTE 这是一段普通说明" }]);
    assert.deepEqual(parseAgentText("这里是建议。\n\nNOTE\n内部记录"), [
      { type: "say", text: "这里是建议。" },
      { type: "note", text: "内部记录" },
    ]);
  });

  it("splits directives without knowing which executor wrote them", () => {
    const actions = parseAgentText([
      "SAY",
      "我去汇总，好了告诉你。",
      "TASK 汇总本周发票",
      "读报销会话，算合计。",
      "REMEMBER rule",
      "发到外部群之前先给我看",
      "ASK",
      "发给谁？",
      "- 财务群",
      "- 先不发",
      "SEND demo:room",
      "本周发票合计 200。",
      "NOTE",
      "正在读报销会话",
      "QUIET",
    ].join("\n"));
    assert.deepEqual(actions.map((action) => action.type), [
      "say", "task", "remember", "ask", "send", "note", "quiet",
    ]);
    assert.equal(actions[1].title, "汇总本周发票");
    assert.equal(actions[2].kind, "rule");
    assert.deepEqual(actions[3].options, ["财务群", "先不发"]);
    assert.equal(actions[4].threadId, "demo:room");
  });

  it("keeps an introduction and processes following task directives", () => {
    assert.deepEqual(parseAgentText("我先处理。\nTASK 汇总\n阅读对话"), [
      { type: "say", text: "我先处理。" },
      { type: "task", title: "汇总", instruction: "阅读对话" },
    ]);
  });

  it("treats an ask without options as a question with no choices", () => {
    const [action] = parseAgentText("ASK\n补充一句");
    assert.equal(action.type, "ask");
    assert.equal(action.question, "补充一句");
    assert.deepEqual(action.options, []);
  });

  it("puts the protocol in the instruction and not an executor name", () => {
    const text = composeInstruction({ memory: "# 规则\n（空）", envelope: "[时间 · 主聊天]\n你好" });
    assert.match(text, /SAY/);
    assert.match(text, /CONTEXT/);
    assert.match(text, /你好/);
    assert.equal(/dsh|cursor/i.test(text), false);
  });

  it("builds recent conversation as context and leaves the current message out", () => {
    const bubbles = [
      { id: "u0", role: "user", kind: "text", turn_state: "cancelled", body: "已取消的正文" },
      { id: "u1", role: "user", kind: "text", turn_state: "done", body: "上下文标记" },
      { id: "a1", role: "agent", kind: "text", turn_state: "done", body: "先前回答" },
      { id: "card", role: "agent", kind: "card", turn_state: "done", body: "不要带上卡片" },
      { id: "u2", role: "user", kind: "text", turn_state: "pending", body: "当前问题" },
      { id: "u3", role: "user", kind: "text", turn_state: "pending", body: "以后再问" },
    ];
    const context = recentConversationContext(bubbles, "u2");
    assert.deepEqual(context.messages, [
      { role: "user", text: "上下文标记" },
      { role: "assistant", text: "先前回答" },
    ]);
    assert.equal(JSON.stringify(context).includes("已取消的正文"), false);
    assert.equal(recentConversationContext(bubbles, "missing"), undefined);
  });
});
