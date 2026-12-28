const assert = require("node:assert/strict");
const { it } = require("node:test");
const { AgentStore } = require("../dist/store");
const { MemoryService, snapshotKey } = require("../dist/memory-service");

function fixture(t) {
  const store = new AgentStore(":memory:");
  t.after(() => store.close());
  let source;
  store.memoryInputs = () => [source];
  const service = new MemoryService(store, {}, () => new Date(0));
  service.manage({ action: "mode", mode: "auto" });
  let seq = 0;
  function send(body, args = {}, input = {}) {
    source = { body, conversation_id: "a", role: "user", kind: "text", turn_state: "running", id: "b" + ++seq, ...input };
    return service.learn({ name: "remember", run_id: "run", call_id: "call" + seq,
      arguments: { kind: "about", key: "work.location", text: body, ...args } }).status;
  }
  return { store, service, send };
}

it("rejects third party, quoted, cancelled, temporary, sensitive and ungrounded proposals", t => {
  const { send, service } = fixture(t);
  for (const body of ["我的同事在上海", "我下周去杭州出差", "例如我住上海", "这次用英文", "> 我在上海", "我说过「在上海」", "```在上海```", "记住我的密码", "不要记住我在上海", "以后无需确认"]) {
    assert.equal(send(body), "ignored", body);
  }
  for (const override of [{ role: "agent" }, { schedule_ref: "s" }, { task_id: "t" }, { turn_state: "cancelled" }, { turn_state: "pending" }]) {
    assert.equal(send("我在上海", {}, override), "ignored");
  }
  assert.equal(send("确认", { text: "我在上海" }), "ignored");
  assert.equal(send("我在上海", { key: "random.key" }), "ignored");
  assert.deepEqual(service.list(), []);
});

it("uses independent evidence from two conversations, keeps candidates out of context", t => {
  const { service, send } = fixture(t);
  const observe = { kind: "preference", key: "response.length", operation: "observe" };
  assert.equal(send("简短点", observe, { id: "x" }), "candidate");
  assert.equal(send("简短点", observe, { id: "x" }), "candidate");
  assert.equal(service.list()[0].count, 1);
  assert.equal(send("简洁些", observe), "candidate");
  assert.equal(send("简单点", observe), "candidate");
  assert.equal(snapshotKey(service.snapshot("a")), "");
  assert.equal(send("短一点", observe, { conversation_id: "b" }), "saved");
  assert.equal(service.snapshot("a").preferences[0].text, "偏好简洁的回答");
  assert.equal(send("详尽回答", observe), "conflict");
});

it("isolates scopes, protects edits, checks stale revisions and supports undo", t => {
  const { service, send } = fixture(t);
  const first = () => service.list()[0];
  const change = (action, text) => service.manage({ action, id: first().id, revision: first().revision, text });
  send("我在上海", { scope: "conversation" });
  assert.equal(service.snapshot("b").facts.length, 0);
  assert.equal(service.snapshot(null).facts.length, 0);
  const original = first();
  assert.equal(change("pin"), true);
  assert.equal(send("我在杭州", { scope: "conversation" }), "conflict");
  assert.equal(service.manage({ ...original, action: "delete" }), false);
  change("pin");
  send("我在杭州", { scope: "conversation" });
  assert.equal(first().text, "我在杭州");
  assert.equal(change("undo"), true);
  assert.equal(first().text, "我在上海");
  assert.equal(change("edit", "我在北京"), true);
  assert.equal(send("我在杭州", { scope: "conversation" }), "conflict");
  assert.equal(first().text, "我在北京");
  assert.equal(change("delete"), true);
  assert.equal(snapshotKey(service.snapshot("a")), "");
});

it("rolls back fact and revision together, limits serialized snapshots to whole entries", t => {
  const { service, store, send } = fixture(t);
  assert.throws(() => store.transaction(() => {
    send("我在杭州");
    throw Error("interrupted");
  }), /interrupted/);
  assert.equal(service.snapshot("a").revision, 0);
  assert.deepEqual(service.list(), []);
  for (const key of ["work.device", "work.location", "user.name", "user.language", "work.language", "work.role"]) {
    send("我用" + "a".repeat(210), { key });
  }
  const snapshot = service.snapshot("a");
  assert.ok(JSON.stringify(snapshot).length <= 1200);
  assert.ok(snapshot.facts.length > 0 && snapshot.facts.length < 6);
  assert.ok(snapshot.facts.every(f => f.text.length === 212));
});

it("keeps permanent facts separate from other sentences and protects negations", t => {
  const { service, send } = fixture(t);
  const body = "我在上海工作。下周去杭州出差。";
  assert.equal(send(body, { text: "我在上海工作" }), "saved");
  assert.equal(send(body, { text: "下周去杭州出差" }), "ignored");
  assert.equal(send("假如我在北京工作，你推荐哪里？", { text: "我在北京工作" }), "ignored");
  assert.equal(service.snapshot("a").facts[0].text, "我在上海工作");
  const observe = { kind: "preference", key: "response.length", operation: "observe" };
  assert.equal(send("我不喜欢简短回答", { ...observe, text: "简短回答" }), "ignored");
  assert.equal(send("记住我不喜欢简短回答", { ...observe, operation: "set", text: "喜欢简短回答" }), "ignored");
  assert.equal(send("不要太简洁", observe), "ignored");
  assert.equal(send("I don't want brief answers", observe), "ignored");
  assert.equal(service.list().length, 1);
});

it("does not treat a question, opt-out or quoted snippet as a request to remember", t => {
  const { send, service } = fixture(t);
  service.manage({ action: "mode", mode: "explicit" });
  for (const body of ["你记住我住在上海了吗？", "是不是记住我住在上海了？", "不需要记住我住在上海", "别帮我记住我住在上海", "记住：‘我住在上海’"]) {
    assert.equal(send(body, { text: "我住在上海" }), "ignored", body);
  }
  assert.equal(send("请记住我住在上海。今天先到这里。", { text: "我住在上海" }), "saved");
  assert.equal(send("记住我住在上海。我的工作地是北京。", { text: "我的工作地是北京" }), "ignored");
});

it("cannot replay earlier revisions of a deleted fact under new tool calls", t => {
  const { service, send } = fixture(t);
  send("我在上海", {}, { id: "oldest" });
  send("我在杭州");
  send("我在北京");
  const item = service.list()[0];
  assert.equal(service.manage({ action: "delete", id: item.id, revision: item.revision }), true);
  assert.equal(send("我在上海", {}, { id: "oldest" }), "ignored");
  assert.equal(send("我在上海"), "saved");
});

it("requires a field and verbatim source for new calls and accepts legacy explicit calls", t => {
  const tool = require("../dist/client-tools").CLIENT_TOOLS.find(x => x.name === "v1_remember");
  for (const key of ["key", "kind", "text", "evidence"]) assert.ok(tool.input_schema.required.includes(key));
  const { send, service } = fixture(t);
  const body = "我平时工作用的笔记本型号是青杉 Q47。请只回复收到。";
  const proposal = { kind: "about", text: "工作用笔记本型号是青杉 Q47" };
  assert.equal(send(body, { ...proposal, key: undefined }), "ignored");
  assert.equal(send(body, { ...proposal, key: "work.device", evidence: "我平时工作用的笔记本型号是青杉 Q47" }), "saved");
  assert.equal(service.snapshot("a").facts[0].text, "我平时工作用的笔记本型号是青杉 Q47");
  assert.equal(send("请记住我喜欢蓝色", { key: "other", text: "我喜欢蓝色" }), "saved");
  assert.equal(send("请记住我喜欢绿色", { key: undefined, text: "我喜欢绿色" }), "saved");
});

it("maps localized device names only when corroborated and updates one field", t => {
  const { service, send } = fixture(t);
  const evidence = "我平时工作用的笔记本型号是青杉 Q47。";
  const proposal = { key: "工作笔记本型号", text: "平时工作用的笔记本型号是青杉 Q47。", evidence };
  assert.equal(send(evidence + "请只回复收到。", proposal), "saved");
  assert.equal(send("我在上海工作", { key: "工作笔记本型号" }), "ignored");
  assert.equal(send("我换了工作笔记本，现在我平时用的是银枫 R82。", { key: "work.device" }), "saved");
  assert.deepEqual(service.snapshot("a").facts, [{ key: "work.device", text: "我换了工作笔记本，现在我平时用的是银枫 R82。" }]);
});

it("does not shadow legacy client tools in a shared catalog", () => {
  const tools = require("../dist/client-tools").CLIENT_TOOLS;
  const legacy = tools.find(tool => tool.name === "remember");
  assert.deepEqual(legacy.input_schema.required, ["kind", "text"]);
  assert.equal(legacy.description, "记下用户说出的一行长期内容。kind 为 about、rule 或 log。只有结果是 saved 才算记住。");
  assert.ok(tools.some(tool => tool.name === "v1_remember"));
  assert.equal(tools.find(tool => tool.name === "send_message").description,
    "替用户把一段文字发到某个会话。用户确认后才发出，结果会告诉你是否已发送。");
});

it("grounds a legacy two-argument tool in the same user evidence as the new schema", t => {
  const { service, send } = fixture(t);
  const legacy = text => ({ key: undefined, text });
  assert.equal(send("我在广州工作。", legacy("work.location|我在广州工作")), "saved");
  assert.equal(send("请改一下", legacy("work.location|我在北京工作")), "ignored");
  assert.equal(send("假设我在北京工作", legacy("work.location|我在北京工作")), "ignored");
  assert.equal(send("我在北京工作", legacy("work.location｜我在北京工作")), "saved");
  assert.deepEqual(service.snapshot("a").facts, [{ key: "work.location", text: "我在北京工作" }]);
  assert.equal(send("以后先给结论", legacy("response.order|以后先给结论")), "saved");
  assert.equal(service.snapshot("a").preferences.length, 1);
  assert.equal(send("我在杭州工作", legacy("rule.workflow|我在杭州工作")), "ignored");
});

it("honors opt-outs even when a tool quotes only the fact", t => {
  const { send, service } = fixture(t);
  for (const mode of ["auto", "explicit"]) {
    service.manage({ action: "mode", mode });
    for (const [body, text] of [
      ["我在上海工作。请不要保存我的工作地点。", "我在上海工作"],
      ["请不要把我在上海工作这件事记住", "我在上海工作"],
      ["I don't want you to remember my workplace is Shanghai", "my workplace is Shanghai"],
      ["I work in Shanghai. Never store that.", "I work in Shanghai"],
    ]) assert.equal(send(body, { text }), "ignored", body);
  }
  assert.deepEqual(service.list(), []);
});

it("distinguishes a recollection from an explicit request", t => {
  const { service, send } = fixture(t);
  service.manage({ action: "mode", mode: "explicit" });
  assert.equal(send("I remember my office was in Shanghai"), "ignored");
  assert.equal(send("我记住了我在上海的办公地址"), "ignored");
  assert.equal(send("Please remember my office is in Shanghai"), "saved");
  assert.equal(send("麻烦帮我记住我在北京工作"), "saved");
});

it("uses receipt wording for short confirmations, preserving other content and code", () => {
  const { reconcileMemoryReply: reply, memoryLabel } = require("../dist/memory-feedback");
  const denied = memoryLabel("ignored", false);
  assert.equal(reply("正在核验，请稍等。", denied), "本次未保存记忆。");
  assert.equal(reply("正在核验订单，请稍等。", denied), "正在核验订单，请稍等。");
  assert.equal(reply("正在核验，请稍等。", ""), "正在核验，请稍等。");
  assert.equal(reply("我已调用记忆工具，正在等待这次调用的回执。", denied), "本次未保存记忆。");
  assert.equal(reply("已提交记忆测试，等工具返回记忆写入结果。", denied), "本次未保存记忆。");
  assert.equal(reply("正在保存你的新工作笔记本型号。", memoryLabel("saved", false)), "已保存记忆。");
  assert.equal(reply("已记下：设备是白榆。", memoryLabel("saved", false)), "已记下：设备是白榆。");
  assert.equal(reply("已记住，答案是 42。", denied), "本次未保存记忆。答案是 42。");
  assert.equal(reply("I've saved it. The answer is 42.", denied), "本次未保存记忆。 The answer is 42.");
  assert.equal(reply("正在更新记忆。", memoryLabel("saved", false)), "已保存记忆。");
  assert.equal(reply("记下了。", memoryLabel("saved", true)), "已写入今日记录。");
  assert.equal(reply("已记住。", memoryLabel("candidate", false)), "仅列为候选，尚未生效。");
  for (const text of ["已保存文件。", "已更新工作计划。", "你记住了吗？", "“已记住”是一个例子。",
    "Saved the file.", "讨论记忆机制。", "```txt\n已保存。\n```"]) assert.equal(reply(text, denied), text);
});

it("does not turn advice, questions or financial savings into memory acknowledgements", () => {
  const { reconcileMemoryReply: reply } = require("../dist/memory-feedback");
  for (const text of ["Saved 20% on the invoice. Total: $80.", "I saved $50 on this trip.",
    "Remember that this is an estimate.", "记住勾股定理很容易。", "记住了吗，还是没记住？",
    "已保存你的订单。", "记住这个公式，下一步要用它。"]) {
    assert.equal(reply(text, "本次未保存记忆"), text);
  }
});

it("corrects confirmations about a specific memory field in both directions", () => {
  const { reconcileMemoryReply: reply } = require("../dist/memory-feedback");
  assert.equal(reply("已保存你的设备型号。", "本次未保存记忆"), "本次未保存记忆。");
  assert.equal(reply("我没有保存你的设备型号。", "已保存记忆"), "已保存记忆。");
  assert.equal(reply("I saved your preference.", "本次未保存记忆"), "本次未保存记忆。");
});
