const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const {
  composeInstruction,
  promptSections,
  recentConversationContext,
  assistantContext,
  parseRecentConversationContext,
} = require("../dist/protocol");
const { DEFAULT_ROLE } = require("../dist/memory");

describe("assistant instruction", () => {
  const envelope = "用户消息（2026-12-24 20:30 Asia/Shanghai）：\n你好";
  const profile = { role: DEFAULT_ROLE, about: "用户在上海", rules: "先给结论", log: "" };

  it("writes the user's sections as text and teaches tools only when the executor has them", () => {
    const text = composeInstruction({ envelope, intro: true, tools: true, profile });
    assert.equal(text.startsWith(`# 你的角色\n${DEFAULT_ROLE}`), true);
    assert.match(text, /# 工具\n.*ask_user/);
    assert.match(text, /stay_quiet 的结果是 noted/);
    assert.match(text, /# 关于用户\n用户在上海/);
    assert.match(text, /# 规则\n一直遵守：\n先给结论/);
    assert.match(text, /# 本轮\n用户消息/);
    assert.equal(text.includes("CONTEXT"), false);
    assert.equal(composeInstruction({ envelope, intro: true, tools: false, profile }).includes("send_message"), false);
    assert.equal(composeInstruction({ envelope, intro: false, tools: true }), `# 本轮\n${envelope}`);
  });

  it("labels who owns each section", () => {
    const sections = promptSections({ envelope, intro: true, tools: true, profile, context: assistantContext({ today: "- 汇总了发票" }) });
    assert.deepEqual(sections.map((section) => [section.source, section.field ?? null]), [
      ["user", "role"],
      ["system", null],
      ["user", "about"],
      ["user", "rules"],
      ["system", null],
      ["turn", null],
    ]);
    assert.match(sections[4].text, /today 是用户今天做过的事/);
  });

  it("replaces the user's sections on a resumed session and marks a cleared one", () => {
    const text = composeInstruction({ envelope, intro: false, tools: true, profile: { ...profile, about: "" } });
    assert.match(text, /^# 记忆已更新\n/);
    assert.match(text, /# 关于用户\n（已清空）/);
    assert.equal(text.includes("# 工具"), false);
  });

  it("keeps today and recent conversation in structured context", () => {
    const conversation = recentConversationContext([
      { id: "b-1", role: "user", kind: "text", turn_state: "done", body: "先前的话" },
      { id: "b-2", role: "user", kind: "text", turn_state: "done", body: "这一轮" },
    ], "b-2");
    const context = assistantContext({ today: "- 汇总了发票", conversation });
    assert.equal(context.type, "assistant_context");
    assert.equal(context.today, "- 汇总了发票");
    assert.equal(context.conversation.messages[0].text, "先前的话");
    assert.deepEqual(parseRecentConversationContext(context), context);
    assert.equal(assistantContext({ today: "" }), undefined);
  });
});

it("preserves memory-only and empty replacement contexts across frozen requests", () => {
  const { parseStartRequest, serializeStartRequest } = require("../dist/start-request");
  for (const facts of [[], [{ key: "work.role", text: "产品" }]]) {
    const memory = { revision: 4, facts, preferences: [], rules: [] };
    const context = assistantContext({ memory });
    assert.deepEqual(context.memory, memory);
    const request = { chainId: "c", executorId: "e", task: "test", clientRequestId: "t", context };
    assert.deepEqual(parseStartRequest(serializeStartRequest(request)), request);
    const crowded = assistantContext({
      memory, today: "\u0001".repeat(2000),
      conversation: { type: "recent_conversation", messages: [{ role: "user", text: "x".repeat(3000) }] },
    });
    assert.ok(JSON.stringify(crowded).length <= 8000);
    assert.deepEqual(crowded.memory, memory);
    assert.deepEqual(parseRecentConversationContext(crowded), crowded);
  }
  assert.equal(parseRecentConversationContext({ type: "assistant_context", memory: {} }), null);
});
