const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } = require("node:fs");
const { mkdtemp, readFile, readdir, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { PersonalAgent, orderConversationResults } = require("../dist/agent");

it("shows answered cards and their attached messages before the final reply without changing stored order", () => {
  const rows = ["u", "final", "queued", "first", "interim", "second", "other"].map((id, i) => ({
    id, conversation_id: "one", created_at: ["a", "a/result/1/0", "b", "c", "c/1", "d", "e"][i],
    kind: id === "final" ? "text" : "card", role: "agent",
  }));
  const cards = ["first", "second", "other"].map(bubble_id => ({
    type: "question", status: "done", run_id: bubble_id === "other" ? "other" : "r", bubble_id,
  }));
  const runs = [{ role: "front", status: "completed", run_id: "r", bubble_id: "u" }];
  assert.deepEqual(orderConversationResults(rows, runs, cards).map(b => b.id),
    ["u", "first", "interim", "second", "final", "queued", "other"]);
  assert.equal(rows[1].id, "final");
  runs[0].last_item_at = "2026-01-01T12:00:00Z";
  rows.push({ id: "later", conversation_id: "one", created_at: "d/2026-01-01T10:01:00Z/id", role: "agent", kind: "text" });
  assert.deepEqual(orderConversationResults(rows, runs, cards).map(b => b.id),
    ["u", "first", "interim", "final", "second", "later", "queued", "other"]);
});
const { selectExecutor } = require("../dist/capabilities");
const { createHttpKernel, KernelRequestError } = require("../dist/kernel");
const { dropStoredOutgoing, readOutgoing, rememberOutgoing } = require("../dist/outbox");
const { agentPageHtml, retainCardChoices } = require("../dist/page");
const { validateAnswers } = require("../dist/questions");
const { AgentLifecycle } = require("../dist/lifecycle");
const { startAgentServer } = require("../dist/server");

// Never discover or launch the user's desktop browser during ordinary tests.
const testChrome = process.env.REGENIC_TEST_CHROME?.trim();
let chromeStartupFailed = false;
function browserIt(name, run) {
  it(name, { skip: testChrome ? false : "REGENIC_TEST_CHROME not set" }, async (t) => {
    if (chromeStartupFailed) return t.skip("Chrome failed to start earlier in this suite");
    await run();
  });
}

describe("personal agent", () => {
  it("renders inline code within bold labels without formatting literal code", () => {
    const { renderRich } = require("../dist/rich-text");
    const escape = (text) => String(text).replaceAll("<", "&lt;");
    assert.equal(renderRich("**服务端（`@regenic/api`）**", escape, escape),
      "<strong>服务端（<code>@regenic/api</code>）</strong>");
    assert.equal(renderRich("`**<demo>**`", escape, escape), "<code>**&lt;demo>**</code>");
    assert.match(renderRich("| A | B |\n| --- | --- |\n| 1 | 2 |\n\n**测试**", escape, escape),
      /<\/table><\/div>\n<strong>测试<\/strong>$/);
    assert.match(renderRich("```sh\npnpm test\n```", escape, escape), /data-act="copy-code"/);
  });

  it("keeps escaped pipes and inline code inside their table cells", () => {
    const { renderRich } = require("../dist/rich-text");
    const escape = text => String(text).replaceAll("<", "&lt;");
    const html = renderRich([
      "| A \\| B | C |", "| --- | --- |",
      "| `x \\| y` | `a || b` |", "| | a \\| b |", "| `<tag> | x` | end |",
    ].join("\n"), escape, escape);
    assert.ok(html.includes("<th>A | B</th><th>C</th>"));
    assert.ok(html.includes("<td><code>x | y</code></td><td><code>a || b</code></td>"));
    assert.ok(html.includes("<td></td><td>a | b</td>"));
    assert.ok(html.includes("<td><code>&lt;tag> | x</code></td><td>end</td>"));
  });

  it("sends a spoken daily request through a normal run when schedule tools are available", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("每天早上九点帮我调研 Regenic", "spoken-daily");
      assert.equal(kernel.starts.length, 1);
      assert.match(kernel.starts[0].task, /每天早上九点帮我调研 Regenic/);
      assert.equal(kernel.starts[0].origin.session_id, agent.snapshot().bubbles.find((bubble) => bubble.client_id === "spoken-daily").id);
    } finally { agent.close(); }
  });

  it("submits a schedule confirmation by Core choice id", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const decisions = [];
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [{
      status: "needs_confirmation",
      operation_id: "op-confirm",
      proposal_id: "prop-1",
      version: 2,
      question: "A similar schedule already exists.",
      changes: { instruction: "Research with citations" },
      expected_destination: { app_id: "regenic.agent", session_id: "b-origin" },
      choices: [
        { id: "keep", label: "Keep the existing schedule" },
        { id: "edit", label: "Update the existing schedule" },
        { id: "create", label: "Create another schedule" },
        { id: "cancel", label: "Cancel" },
      ],
    }];
    kernel.resolveScheduleProposal = async (proposalId, input) => {
      decisions.push({ proposalId, ...input });
      return { status: "committed", operation_id: "op-confirm", tool: "create_schedule", timezone: "Asia/Shanghai" };
    };
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("每天早上九点帮我调研 Regenic", "spoken-confirm");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "需要确认";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question" && item.status === "open");
      assert.ok(card);
      assert.deepEqual(card.payload.items[0].options, ["keep", "edit", "create", "cancel"]);
      assert.equal(card.payload.items[0].option_labels.create, "另建一条");
      assert.equal(card.payload.items[0].option_labels.edit, "按这次要求调整");
      assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === card.bubble_id).body, /Research with citations/);
      assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === card.bubble_id).body, /发送至：当前对话/);
      await agent.answer(card.id, [{ id: "decision", selected: ["create"] }]);
      assert.deepEqual(decisions, [{ proposalId: "prop-1", decision: "create", version: 2 }]);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("已保存定时任务")), true);
      const saved = agent.snapshot().cards.find((item) => item.type === "schedule");
      assert.ok(saved);
      assert.equal(saved.payload.operation_id, "op-confirm");
      assert.equal(saved.payload.timezone, "Asia/Shanghai");
    } finally { agent.close(); }
  });

  it("reopens a schedule confirmation when submission is uncertain", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const proposal = {
      status: "needs_confirmation",
      operation_id: "op-uncertain",
      proposal_id: "prop-uncertain",
      version: 1,
      question: "A similar schedule already exists.",
      choices: [
        { id: "keep", label: "Keep" },
        { id: "create", label: "Create" },
      ],
    };
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [proposal];
    kernel.resolveScheduleProposal = async () => { throw new Error("network lost"); };
    const agent = new PersonalAgent({ dataDir, kernel });
    await agent.start();
    try {
      await agent.postMessage("创建相似定时任务", "uncertain-confirm");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "需要确认";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id === "prop-uncertain");
      assert.ok(card);
      await agent.answer(card.id, [{ id: "decision", selected: ["create"] }]);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "open");
      assert.match(agent.snapshot().cards.find((item) => item.id === card.id).payload.notice, /无法确认/);
      await agent.poll();
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "open");
      assert.match(agent.snapshot().cards.find((item) => item.id === card.id).payload.notice, /无法确认/);
      assert.deepEqual(agent.snapshot().cards.find((item) => item.id === card.id).payload.answer, [
        { id: "decision", selected: ["create"] },
      ]);
    } finally { agent.close(); }
  });

  it("reconciles an uncertain schedule confirmation before offering a retry", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const proposal = {
      status: "needs_confirmation",
      operation_id: "op-reconciled",
      proposal_id: "prop-reconciled",
      version: 1,
      question: "Create this schedule?",
      choices: [{ id: "create", label: "Create" }],
    };
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [proposal];
    kernel.resolveScheduleProposal = async () => { throw new Error("response lost"); };
    kernel.getScheduleOperation = async (operationId) => ({
      status: "committed",
      operation_id: operationId,
      tool: "create_schedule",
      schedule_id: "flow-reconciled",
      title: "Reconciled schedule",
      version: 2,
    });
    const agent = new PersonalAgent({ dataDir, kernel });
    await agent.start();
    try {
      await agent.postMessage("创建定时任务", "reconciled-confirm");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "需要确认";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id === "prop-reconciled");
      assert.ok(card);
      assert.equal(card.payload.operation_id, "op-reconciled");
      await agent.answer(card.id, [{ id: "decision", selected: ["create"] }]);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      assert.equal(agent.snapshot().cards.some((item) =>
        item.type === "schedule" && item.payload.schedule_id === "flow-reconciled"), true);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).payload.notice, null);
    } finally { agent.close(); }
  });

  it("expires an operation-keyed confirmation after a terminal receipt", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    let receipt = {
      status: "needs_confirmation",
      operation_id: "op-only-confirmation",
      version: 1,
      question: "Confirm the schedule?",
      choices: [{ id: "create", label: "Create" }],
    };
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [receipt];
    const agent = new PersonalAgent({ dataDir, kernel });
    await agent.start();
    try {
      await agent.postMessage("创建定时任务", "operation-confirm");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "需要确认";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id === "op-only-confirmation");
      assert.ok(card);
      receipt = {
        status: "committed",
        operation_id: "op-only-confirmation",
        tool: "create_schedule",
        schedule_id: "flow-operation-only",
        version: 2,
      };
      await agent.poll();
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "expired");
    } finally { agent.close(); }
  });

  it("keeps an ask_user card after Core already issued a schedule proposal", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [{
      status: "rejected",
      operation_id: "op-declined",
      proposal_id: "pr-declined",
      tool: "create_schedule",
      message: "The proposal was cancelled. Nothing was created.",
    }];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("每天早上九点帮我调研 Regenic", "spoken-protocol");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pending(runId, "ask_user", {"questions": [{"prompt": "系统里已有相似任务，你想怎么处理？", "options": ["保留现有任务", "另建一条", "取消"]}]});
      await agent.poll();
      await agent.poll();
      const question = agent.snapshot().cards.find((card) => card.type === "question" && card.payload.source === "run");
      assert.ok(question);
      assert.equal(question.status, "open");
    } finally { agent.close(); }
  });

  it("sends a short confirmation phrase through a normal run", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("另建一条", "tool-mode-create");
      assert.equal(kernel.starts.length, 1);
      assert.match(kernel.starts[0].task, /另建一条/);
    } finally { agent.close(); }
  });

  it("marks a model schedule claim without a Core receipt as unconfirmed", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("每天早上九点帮我调研 Regenic", "spoken-unconfirmed");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "已保存定时任务，每天九点执行。";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("未确认创建")), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("报告会回到当前对话")), false);
    } finally { agent.close(); }
  });

  it("shows the real report destination on a saved schedule card", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [{
      status: "committed",
      operation_id: "op-pause",
      tool: "pause_schedule",
      schedule_id: "flow-7",
      title: "每日调研",
      timezone: "Asia/Shanghai",
      next_run_at: "2026-12-25T01:00:00.000Z",
      enabled: false,
      destination: "other_conversation",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("先停一下", "pause-other");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "已暂停";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      await agent.poll();
      const saved = agent.snapshot().cards.find((item) => item.type === "schedule");
      assert.ok(saved);
      assert.equal(saved.payload.destination, "other_conversation");
      assert.equal(saved.payload.destination_label, "其他对话");
      assert.equal(saved.payload.title, "每日调研");
      assert.match(saved.payload.recurrence_label, /每天 09:00/);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("报告发送至其他对话")), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("当前对话")), false);
      const page = agentPageHtml();
      assert.match(page, /schedule-compose/);
      assert.match(page, /scheduleDraftRef/);
      assert.match(page, /立即试跑/);
      assert.match(page, /执行历史/);
      assert.match(page, /报告发送至：/);
    } finally { agent.close(); }
  });

  it("shows the kept schedule snapshot instead of an empty saved card", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [{
      status: "committed",
      operation_id: "op-keep",
      tool: "create_schedule",
      schedule_id: "flow-7",
      title: "每日调研 · Regenic",
      timezone: "Asia/Shanghai",
      next_run_at: "2026-12-25T01:00:00.000Z",
      enabled: true,
      kept: true,
      destination: "original_conversation",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("保留现有任务", "keep-existing");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "已保留";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      await agent.poll();
      const saved = agent.snapshot().cards.find((item) => item.type === "schedule");
      assert.ok(saved);
      assert.equal(saved.payload.schedule_id, "flow-7");
      assert.equal(saved.payload.title, "每日调研 · Regenic");
      assert.equal(saved.payload.destination_label, "原对话");
      assert.match(saved.payload.recurrence_label, /每天 09:00/);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("已保留现有任务")), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "已保存定时任务。"), false);
      const page = agentPageHtml();
      assert.match(page, /立即试跑/);
      assert.match(page, /执行历史/);
    } finally { agent.close(); }
  });

  it("runs schedule card actions through the kernel flow APIs", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.flows = [{ id: "flow-7", name: "每日调研", config: { enabled: true } }];
    kernel.flowRuns = [{ status: "completed", started_at: "2026-12-16T01:00:00.000Z", summary: "今日结论" }];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
      timeZone: "Asia/Shanghai",
    });
    await agent.start();
    try {
      await agent.trySchedule("flow-7");
      await agent.setScheduleEnabled("flow-7", false);
      await agent.showScheduleHistory("flow-7");
      assert.deepEqual(kernel.tries, ["flow-7"]);
      assert.equal(kernel.flows[0].config.enabled, false);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("已单独试跑")), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("已暂停定时任务")), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("今日结论")), true);
    } finally { agent.close(); }
  });

  it("keeps an open similar-task confirmation from becoming a saved card", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [{
      status: "needs_confirmation",
      operation_id: "op-similar",
      proposal_id: "prop-similar",
      version: 1,
      question: "A similar schedule already exists.",
      schedule_id: "flow-7",
      choices: [
        { id: "keep", label: "Keep the existing schedule" },
        { id: "edit", label: "Update the existing schedule" },
        { id: "create", label: "Create another schedule" },
        { id: "cancel", label: "Cancel" },
      ],
    }];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("每天早上九点帮我调研 Regenic", "spoken-similar");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "需要确认";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      await agent.poll();
      assert.equal(agent.snapshot().cards.some((item) => item.type === "question" && item.status === "open"), true);
      assert.equal(agent.snapshot().cards.some((item) => item.type === "schedule"), false);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("已保存定时任务")), false);
    } finally { agent.close(); }
  });

  it("shows a later original-conversation receipt as the current chat when the report still lands here", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("每天早上九点帮我调研 Regenic", "create-here");
      const origin = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "create-here").id;
      kernel.listScheduleOperations = async () => [{
        status: "committed",
        operation_id: "op-pause-here",
        tool: "pause_schedule",
        schedule_id: "flow-7",
        title: "每日调研",
        timezone: "Asia/Shanghai",
        enabled: false,
        destination: "original_conversation",
        report_to: { app_id: "regenic.agent", session_id: origin, request_id: origin },
        schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
      }];
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "已暂停";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      await agent.poll();
      const saved = agent.snapshot().cards.find((item) => item.type === "schedule");
      assert.ok(saved);
      assert.equal(saved.payload.destination, "current_conversation");
      assert.equal(saved.payload.destination_label, "当前对话");
    } finally { agent.close(); }
  });

  it("offers follow-up actions when a schedule report arrives and carries the task reference", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [{
      status: "committed",
      operation_id: "op-create-report",
      tool: "create_schedule",
      schedule_id: "flow-7",
      title: "每日调研",
      timezone: "Asia/Shanghai",
      enabled: true,
      destination: "current_conversation",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("每天早上九点帮我调研 Regenic", "create-report");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "已保存";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      const destination = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "create-report").id;
      kernel.pushDelivery({
        key: "flow-7/1",
        schedule_id: "flow-7",
        run_id: "run-occ",
        destination_id: destination,
        request_id: destination,
        app_id: "regenic.agent",
        body: "今日结论",
        disposition: "notify",
      });
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.startsWith("今日结论")), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("可以继续追问、修改或暂停")), true);
      const reportCard = agent.snapshot().cards.find((item) => item.type === "schedule" && item.payload.schedule_id === "flow-7" && item.question_id === "schedule-delivery:flow-7/1");
      assert.ok(reportCard);
      await agent.acceptMessages([{ text: "先停一下", clientId: "pause-follow", scheduleRef: "flow-7" }]);
      await agent.poll();
      assert.equal(kernel.starts.at(-1).origin.schedule_ref, "flow-7");
      const pauseRun = kernel.starts.at(-1).returned.run_id;
      kernel.runs.get(pauseRun).status = "completed";
      kernel.runs.get(pauseRun).summary = "已暂停";
      kernel.runs.get(pauseRun).result_kind = "message";
      await agent.poll();
      await agent.postMessage("帮我总结（只要重点）", "unrelated-parentheses");
      assert.equal(kernel.starts.at(-1).origin.schedule_ref, undefined);
    } finally { agent.close(); }
  });

  it("restores a saved schedule card from the persisted receipt after restart", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [{
      status: "committed",
      operation_id: "op-restart",
      tool: "create_schedule",
      schedule_id: "flow-7",
      title: "每日调研",
      timezone: "Asia/Shanghai",
      enabled: true,
      destination: "current_conversation",
      schedule: { frequency: "daily", time: "09:00", timezone: "Asia/Shanghai" },
    }];
    let agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("每天早上九点帮我调研 Regenic", "restart-card");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "已保存";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      assert.equal(agent.snapshot().cards.filter((item) => item.type === "schedule").length, 1);
      agent.close();
      kernel.listScheduleOperations = async () => {
        throw new Error("offline");
      };
      agent = new PersonalAgent({
        dataDir,
        kernel,
        now: () => new Date("2026-12-16T07:00:00.000Z"),
      });
      await agent.start();
      assert.equal(agent.snapshot().cards.filter((item) => item.type === "schedule" && item.payload.operation_id === "op-restart").length, 1);
    } finally { agent.close(); }
  });

  it("does not treat a list receipt as a saved schedule", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.scheduleTools = async () => true;
    kernel.listScheduleOperations = async () => [{
      status: "committed",
      operation_id: "op-list",
      tool: "list_schedules",
    }];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    try {
      await agent.postMessage("如何设置每天九点调研？", "advice-list");
      const runId = kernel.starts[0].returned.run_id;
      kernel.runs.get(runId).status = "completed";
      kernel.runs.get(runId).summary = "可以每天九点安排只读调研，报告发回这个对话。";
      kernel.runs.get(runId).result_kind = "message";
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("已保存定时任务")), false);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("未确认创建")), false);
    } finally { agent.close(); }
  });

  it("chooses an executor by capability, not by its label", () => {
    const chosen = selectExecutor([
      { id: "inst-dsh", label: "DSH", interactive: false, steer: false, cancel: false, prompts: true },
      { id: "inst-other", label: "Cursor", interactive: true, steer: false, cancel: true, prompts: true },
    ]);
    assert.equal(chosen.id, "inst-other");
    assert.equal(selectExecutor([chosen], "inst-dsh"), null);
  });

  it("keeps kernel paths inside the kernel client", async () => {
    const sourceDir = join(__dirname, "..", "src");
    const files = (await readdir(sourceDir, { recursive: true })).filter((file) => file.endsWith(".ts"));
    assert.ok(files.some((file) => file.startsWith("orchestration")));
    for (const file of files) {
      if (file === "kernel.ts") continue;
      const source = await readFile(join(sourceDir, file), "utf8");
      assert.equal(source.includes("/v1/me"), false, file);
      assert.equal(source.includes("@regenic/"), false, file);
    }
  });

  it("keeps single-turn messages out of automatic planning", async () => {
    const {agent,kernel}=await openAgent();
    await agent.postMessage("核查", "single-turn-test");
    assert.ok(kernel.starts[0].clientTools.every(t=>t.name!=="start_task_group"));
    agent.close();
  });

  it("limits planning to admitted executor ids", async t => {
    const {agent,kernel}=await openAgent();
    const previous=process.env.REGENIC_GROUP_EXECUTORS;
    t.after(()=>{if(previous===undefined)delete process.env.REGENIC_GROUP_EXECUTORS;else process.env.REGENIC_GROUP_EXECUTORS=previous;});
    process.env.REGENIC_GROUP_EXECUTORS=agent.snapshot().executor_id;
    await agent.postMessage("并行核查", "scoped-turn");
    assert.doesNotMatch(kernel.starts[0].task,/inst-b/);
    assert.ok(kernel.starts[0].clientTools.some(t=>t.name==="start_task_group"));
    agent.close();
  });

  it("keeps a frozen auto plan dormant on replay and dispatches the approved edit once", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("并行核对再汇总", "auto");
    const first = kernel.starts[0];
    const runId = first.returned.run_id;
    assert.ok(first.clientTools.some((t) => t.name === "start_task_group"));
    assert.match(first.task, /start_task_group/);
    assert.match(first.task, /inst-b/);
    const call = kernel.pending(runId, "start_task_group", {
      goal: "版本进度",
      steps: [{ instruction: "查提交" }, { instruction: "查发布", executor_id: "inst-b" }],
    });
    kernel.answerError = new Error("lost receipt");
    await agent.poll();
    const g = agent.snapshot().task_groups[0];
    assert.equal(g.phase, "awaiting_approval");
    assert.deepEqual(
      g.steps.map((s) => s.executor_id),
      ["inst-a", "inst-b", "inst-a"],
    );
    assert.equal(kernel.starts.length, 1);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    try {
      await restarted.start();
      kernel.runs.get(runId).pending_calls = [call];
      kernel.statusMoves.add(runId);
      await restarted.poll();
      assert.equal(kernel.answers.at(-1).input.result.group_id, g.id);
      assert.equal(restarted.snapshot().task_groups.length, 1);
      assert.equal(kernel.starts.length, 1);
      const approve = {
        action: "approve",
        client_request_id: "approve",
        expected_version: g.version,
        plan: {
          goal: "新目标",
          executor_id: "inst-b",
          steps: [
            { instruction: "改查提交", executor_id: "inst-a" },
            { instruction: "改查发布", executor_id: "inst-b" },
          ],
        },
      };
      restarted.groupAction(g.id, approve);
      restarted.groupAction(g.id, approve);
      assert.throws(() => restarted.groupAction(g.id, { ...approve, client_request_id: "other" }), /变化/);
      await restarted.poll();
      assert.equal(kernel.starts.length, 3);
      assert.match(kernel.starts[1].task, /改查提交/);
      assert.match(kernel.starts[2].task, /改查发布/);
      for (let i = 1; i <= 2; i++) {
        assert.deepEqual(kernel.starts[i].clientTools.map((t) => t.name), ["report_result", "ask_coordinator", "propose_message", "note_progress"]);
        kernel.complete(kernel.starts[i].returned.run_id, "材料" + i);
      }
      await restarted.poll();
      assert.equal(kernel.starts.length, 4);
      assert.equal(kernel.starts[3].executorId, "inst-b");
      assert.match(kernel.starts[3].task, /新目标/);
      kernel.complete(kernel.starts[3].returned.run_id, "汇总结论");
      await restarted.poll();
      assert.equal(restarted.snapshot().task_groups[0].phase, "delivered");
      assert.equal(restarted.snapshot().bubbles.filter((b) => b.body === "汇总结论").length, 1);
    } finally {
      restarted.close();
    }
  });

  it("rejects model approvals, unknown executors and repeat plans; decline stays final", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("比较两个方案", "two");
      const runId = kernel.starts[0].returned.run_id;
      const plan = { goal: "对比", steps: [{ instruction: "甲" }, { instruction: "乙" }] };
      for (const invalid of [
        { ...plan, approved: true },
        { ...plan, executor_id: "missing" },
        { ...plan, steps: [plan.steps[0], plan.steps[0]] },
      ]) {
        kernel.pending(runId, "start_task_group", invalid);
        await agent.poll();
        assert.ok(kernel.answers.at(-1).input.error);
        assert.equal(agent.snapshot().task_groups.length, 0);
      }
      kernel.pending(runId, "start_task", { title: "另开", instruction: "跳过确认" });
      kernel.pending(runId, "start_task_group", plan);
      await agent.poll();
      const g = agent.snapshot().task_groups[0];
      assert.equal(g.phase, "awaiting_approval");
      agent.groupAction(g.id, { action: "decline", client_request_id: "decline", expected_version: g.version });
      kernel.pending(runId, "start_task_group", plan);
      await agent.poll();
      assert.equal(agent.snapshot().task_groups.length, 1);
      assert.equal(agent.snapshot().task_groups[0].phase, "stopped");
      assert.equal(kernel.starts.length, 1);
    } finally {
      agent.close();
    }
  });

  it("rejects normalized duplicates but only hints at summary or dependent steps on the card", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("比较两个仓库", "dedupe");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pending(runId, "start_task_group", {
        goal: "对比",
        steps: [{ instruction: "请查一下甲仓库存。" }, { instruction: "查甲仓库存" }],
      });
      await agent.poll();
      assert.match(kernel.answers.at(-1).input.error, /步骤 2 与步骤 1 重复/);
      assert.equal(agent.snapshot().task_groups.length, 0);
      const instructions = ["查甲仓库存", "根据步骤1的结果查乙仓", "汇总以上结果，输出对比表格"];
      kernel.pending(runId, "start_task_group", {
        goal: "对比库存",
        steps: instructions.map((instruction) => ({ instruction })),
      });
      await agent.poll();
      const g = agent.snapshot().task_groups[0];
      assert.equal(g.phase, "awaiting_approval");
      assert.equal(g.goal, "对比库存");
      assert.deepEqual(g.steps.filter((s) => s.key !== "__summary").map((s) => s.instruction), instructions);
      const { planWarnings } = require("../dist/orchestration/planner");
      const hints = planWarnings(instructions);
      assert.equal(hints[0], "");
      assert.match(hints[1], /没有声明依赖/);
      assert.equal(planWarnings([{ instruction: instructions[1], depends_on: [1] }])[0], "");
      assert.match(hints[2], /最终汇总重复/);
      assert.deepEqual(
        planWarnings(["列出金额在1万元以上的订单", "汇总各地区销售数据", "第一步先查库存，第二步再核对合同"]),
        ["", "", ""],
      );
      const html = agentPageHtml();
      assert.match(html, /const planHints = function planWarnings/);
      assert.match(html, /自动：在批准范围内可新增步骤、重试和部分交付/);
      assert.match(html, /最多启动次数/);
      assert.match(html, /当前不能隔离工作区/);
      assert.match(html, /改为依次执行/);
      assert.match(html, /data-plan-pace/);
      assert.match(html, /协调者处理中/);
      assert.match(html, /由我回答/);
      assert.match(html, /跟进已完成步骤/);
      assert.match(html, /发送跟进/);
      assert.match(html, /活动 · /);
      assert.match(html, /UTC · /);
      assert.match(html, /group-gate/);
      assert.match(html, /需要你决定/);
      assert.match(html, /renderQuestion\(\{id:"gate-"/);
      assert.match(html, /group-question/);
      assert.match(html, /data-worker-question/);
      assert.match(html, /renderQuestion\(\{id:"question-"/);
      for (const [, body] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new (require("node:vm").Script)(body);
    } finally {
      agent.close();
    }
  });

  async function approvedGroup(agent, kernel, steps, approve = {}) {
    await agent.postMessage("协作核查", "worker-" + Math.random());
    const runId = kernel.starts.at(-1).returned.run_id;
    kernel.pending(runId, "start_task_group", { goal: "核查结论", steps });
    await agent.poll();
    const g = agent.snapshot().task_groups.at(-1);
    agent.groupAction(g.id, { action: "approve", client_request_id: "approve-" + g.id, expected_version: g.version, ...approve });
    await agent.poll();
    return agent.snapshot().task_groups.find((item) => item.id === g.id);
  }

  async function finishWorker(agent, kernel, start, outcome, summary) {
    kernel.pending(start.returned.run_id, "report_result", { outcome, summary });
    await agent.poll();
    kernel.runs.get(start.returned.run_id).pending_calls = [];
    kernel.complete(start.returned.run_id, "");
    await agent.poll();
  }

  it("accepts one structured report per attempt and uses it as the step result", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      assert.equal(workers.length, 2);
      assert.match(workers[0].task, /协作步骤工具/);
      assert.match(workers[0].task, /不要写入。不要自己外发或委派工作/);
      assert.match(workers[0].task, /只能调用 propose_message/);
      const runId = workers[0].returned.run_id;
      kernel.pending(runId, "report_result", { outcome: "succeeded", summary: "库存 34" });
      await agent.poll();
      assert.deepEqual(kernel.answers.at(-1).input.result, { status: "recorded" });
      kernel.pending(runId, "report_result", { outcome: "succeeded", summary: "改成 35" });
      await agent.poll();
      assert.match(kernel.answers.at(-1).input.error, /只能提交一次/);
      kernel.runs.get(runId).pending_calls = [];
      kernel.complete(runId, "");
      kernel.complete(workers[1].returned.run_id, "合同齐全");
      await agent.poll();
      const step = agent.snapshot().task_groups.find((item) => item.id === g.id).steps[0];
      assert.equal(step.state, "ready");
      assert.equal(step.text, "库存 34");
      const summary = kernel.starts.at(-1);
      assert.match(summary.task, /库存 34/);
    } finally {
      agent.close();
    }
  });

  it("records reported files and can serialize a plan that would otherwise run in parallel", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const parallel = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      assert.equal(parallel.workspace_warning, true);
      assert.equal(kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result")).length, 2);
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      kernel.pending(workers[0].returned.run_id, "report_result", {
        outcome: "succeeded",
        summary: "库存 34",
        artifacts: { branch: "worker/stock", files: ["inventory.md"] },
      });
      await agent.poll();
      const reported = agent.snapshot().task_groups.find((item) => item.id === parallel.id).steps[0];
      assert.deepEqual(reported.artifacts, { branch: "worker/stock", files: ["inventory.md"] });
    } finally {
      agent.close();
    }
  });

  it("shows kernel worktrees, serves their diff, and merges only after the user decides", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.worktree = true;
      await agent.poll();
      const g = await approvedGroup(agent, kernel, [{ instruction: "改库存" }, { instruction: "改合同" }]);
      assert.equal(g.workspace_warning, false);
      const workers = kernel.starts.filter((start) => start.workspace);
      assert.equal(workers.length, 2);
      assert.equal(workers[0].workspace.name, g.id + "-step1");
      assert.equal(workers[1].workspace.name, g.id + "-step2");
      assert.match(workers[0].task, /可以改当前工作区里的文件/);
      assert.equal(workers[0].task.includes("不要写入"), false);
      kernel.complete(workers[0].returned.run_id, "已改 " + workers[0].workspace.name);
      await agent.poll();
      const ready = agent.snapshot().task_groups.find((item) => item.id === g.id);
      await agent.submitGroupAction(g.id, {
        action: "follow_up",
        step_key: ready.steps[0].key,
        text: "再核对一遍库存",
        expected_task_id: ready.steps[0].task_id,
        expected_run_id: ready.steps[0].run_id,
        expected_version: ready.version,
        client_request_id: "follow-" + g.id,
      });
      await agent.poll();
      const follow = kernel.starts.filter((start) => start.task.includes("本次跟进")).at(-1);
      assert.match(follow.task, /可以改当前工作区里的文件/);
      assert.equal(follow.task.includes("不要写入"), false);
      kernel.complete(follow.returned.run_id, "已复核 " + workers[0].workspace.name);
      kernel.complete(workers[1].returned.run_id, "已改 " + workers[1].workspace.name);
      await agent.poll();
      const summary = kernel.starts.at(-1);
      assert.match(summary.task, /只能调用 propose_message/);
      assert.equal(summary.task.includes("禁止外发和写入"), false);
      kernel.complete(summary.returned.run_id, "汇总结论");
      await agent.poll();
      const delivered = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(delivered.phase, "delivered");
      assert.equal(delivered.worktree_open, true);
      assert.equal(delivered.steps[0].workspace.branch, "regenic/" + g.id + "-step1");
      assert.equal(delivered.steps[0].workspace.target, "main");
      assert.equal(delivered.gate.options[0], "合并到 main");
      assert.match(delivered.gate.question, /请先查看各步改动/);
      assert.match(agentPageHtml(), /data-worktree-review/);
      const diff = await agent.groupDiff(g.id, "step1");
      assert.match(diff.diff, /from-/);
      assert.equal(diff.next_cursor, 200);
      const nextDiff = await agent.groupDiff(g.id, "step1", diff.next_cursor);
      assert.match(nextDiff.diff, /page-two/);
      assert.equal(nextDiff.next_cursor, null);
      await agent.submitGroupAction(g.id, {
        action: "resolve_gate",
        gate_id: delivered.gate.id,
        resolution: delivered.gate.options[0],
        expected_version: delivered.version,
        client_request_id: "merge-" + g.id,
      });
      assert.equal(kernel.merges.length >= 2, true);
      assert.equal(kernel.merges[0].target, "main");
      assert.equal(kernel.merges[0].expected_head, "headcommit");
      const merged = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(merged.gate, null);
      assert.equal(merged.worktree_open, false);
    } finally {
      agent.close();
    }
  });

  it("lets the user reopen a kept worktree decision and starts a new checkout after merge", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.worktree = true;
      await agent.poll();
      const g = await approvedGroup(agent, kernel, [{ instruction: "改库存" }, { instruction: "改合同" }]);
      for (const start of kernel.starts.filter((item) => item.workspace && (item.workspace.name.endsWith("-step1") || item.workspace.name.endsWith("-step2")))) {
        kernel.complete(start.returned.run_id, "已改");
      }
      await agent.poll();
      kernel.complete(kernel.starts.at(-1).returned.run_id, "汇总结论");
      await agent.poll();
      let current = agent.snapshot().task_groups.find((item) => item.id === g.id);
      await agent.submitGroupAction(g.id, {
        action: "resolve_gate",
        gate_id: current.gate.id,
        resolution: "先保留",
        expected_version: current.version,
        client_request_id: "keep-" + g.id,
      });
      current = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(current.gate, null);
      assert.equal(current.worktree_kept, true);
      assert.equal((kernel.merges ?? []).length, 0);
      await agent.submitGroupAction(g.id, {
        action: "review_worktree",
        expected_version: current.version,
        client_request_id: "review-" + g.id,
      });
      current = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(current.gate.options[0], "合并到 main");
      await agent.submitGroupAction(g.id, {
        action: "resolve_gate",
        gate_id: current.gate.id,
        resolution: current.gate.options[0],
        expected_version: current.version,
        client_request_id: "merge-kept-" + g.id,
      });
      current = agent.snapshot().task_groups.find((item) => item.id === g.id);
      await agent.submitGroupAction(g.id, {
        action: "revise_goal",
        goal: "再改一次库存和合同",
        affected: ["step1", "step2"],
        expected_version: current.version,
        client_request_id: "redo-" + g.id,
      });
      await agent.poll();
      const redo = kernel.starts.filter((start) => start.workspace?.name.includes("-r"));
      assert.equal(redo.length >= 2, true);
      assert.equal(redo.some((start) => start.workspace.name === g.id + "-step1"), false);
    } finally {
      agent.close();
    }
  });

  it("names a merge conflict and still lets the user abandon the remaining worktree", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.worktree = true;
      await agent.poll();
      const g = await approvedGroup(agent, kernel, [{ instruction: "改库存" }, { instruction: "改合同" }]);
      for (const start of kernel.starts.filter((item) => item.workspace)) kernel.complete(start.returned.run_id, "已改");
      await agent.poll();
      kernel.complete(kernel.starts.at(-1).returned.run_id, "汇总结论");
      await agent.poll();
      kernel.mergeConflicts = { [g.id + "-step2"]: ["shared.txt"] };
      let current = agent.snapshot().task_groups.find((item) => item.id === g.id);
      await assert.rejects(
        agent.submitGroupAction(g.id, {
          action: "resolve_gate",
          gate_id: current.gate.id,
          resolution: current.gate.options[0],
          expected_version: current.version,
          client_request_id: "merge-conflict-" + g.id,
        }),
        /步骤 2和已合并到 main 的改动冲突：shared\.txt/,
      );
      assert.deepEqual(kernel.merges.map((item) => item.name), [g.id + "-step1"]);
      current = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(current.worktree_open, true);
      assert.match(current.gate.question, /步骤 2和已合并到 main 的改动冲突：shared\.txt。已合并的步骤不受影响。请决定剩下的工作区/);
      assert.deepEqual(current.gate.proposal?.workspaces?.map((item) => item.name) ?? [g.id + "-step2"], [g.id + "-step2"]);
      assert.equal(current.steps[0].workspace, null);
      assert.equal(current.steps[1].workspace.branch, "regenic/" + g.id + "-step2");
      await assert.rejects(agent.groupDiff(g.id, "step1"), /没有独立工作区/);
      await agent.submitGroupAction(g.id, {
        action: "resolve_gate",
        gate_id: current.gate.id,
        resolution: "放弃这些改动",
        expected_version: current.version,
        client_request_id: "abandon-rest-" + g.id,
      });
      assert.deepEqual(kernel.abandons.map((item) => item.name), [g.id + "-step2"]);
      current = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(current.gate, null);
      assert.equal(current.worktree_open, false);
    } finally {
      agent.close();
    }
  });

  it("asks to close isolated worktrees after a group is stopped", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.worktree = true;
      await agent.poll();
      const g = await approvedGroup(agent, kernel, [{ instruction: "改库存" }, { instruction: "改合同" }]);
      const running = agent.snapshot().task_groups.find((item) => item.id === g.id);
      await agent.submitGroupAction(g.id, {
        action: "stop",
        expected_version: running.version,
        client_request_id: "stop-" + g.id,
      });
      await agent.poll();
      const stopped = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(stopped.phase, "stopped");
      assert.equal(stopped.worktree_open, true);
      assert.match(stopped.gate.question, /本组已停止/);
      assert.equal(stopped.gate.options[1], "放弃这些改动");
      await agent.submitGroupAction(g.id, {
        action: "resolve_gate",
        gate_id: stopped.gate.id,
        resolution: "放弃这些改动",
        expected_version: stopped.version,
        client_request_id: "abandon-stopped-" + g.id,
      });
      const closed = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(closed.gate, null);
      assert.equal(closed.worktree_open, false);
      assert.equal((kernel.abandons ?? []).length >= 2, true);
    } finally {
      agent.close();
    }
  });

  it("saves a git workspace root so isolated checkouts can start", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.workspace = { root: null, ready: false };
      kernel.getWorkspace = async () => kernel.workspace;
      kernel.putWorkspace = async ({ root }) => {
        if (root !== "/tmp/repo") throw new KernelRequestError(400, "invalid_config", "root must be a git checkout");
        kernel.workspace = { root, ready: true };
        kernel.worktree = true;
        return kernel.workspace;
      };
      await agent.poll();
      assert.equal(agent.snapshot().workspace.ready, false);
      await agent.postMessage("协作核查", "workspace-plan");
      kernel.pending(kernel.starts.at(-1).returned.run_id, "start_task_group", {
        goal: "核查结论",
        steps: [{ instruction: "改库存" }, { instruction: "改合同" }],
      });
      await agent.poll();
      const planned = agent.snapshot().task_groups.at(-1);
      assert.equal(planned.workspace_warning, true);
      await assert.rejects(() => agent.saveWorkspace("repo"), /绝对路径/);
      await assert.rejects(() => agent.saveWorkspace("/tmp/not-git"), /git 仓库/);
      await agent.saveWorkspace("/tmp/repo");
      await agent.poll();
      const ready = agent.snapshot();
      assert.equal(ready.workspace.root, "/tmp/repo");
      assert.equal(ready.workspace.ready, true);
      const current = ready.task_groups.find((item) => item.id === planned.id);
      assert.equal(current.workspace_warning, false);
      agent.groupAction(planned.id, {
        action: "approve",
        client_request_id: "approve-" + planned.id,
        expected_version: current.version,
      });
      await agent.poll();
      assert.equal(kernel.starts.filter((start) => start.workspace).length >= 2, true);
      assert.match(agentPageHtml(), /保存工作区/);
    } finally {
      agent.close();
    }
  });

  it("shows why a worktree start was refused", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.worktree = true;
      kernel.worktreeError = "worktree_limit";
      await agent.poll();
      const g = await approvedGroup(agent, kernel, [{ instruction: "改库存" }, { instruction: "改合同" }]);
      const failed = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(failed.steps[0].state, "failed");
      assert.equal(failed.steps[0].status_line, "同时打开的工作区已达上限");
    } finally {
      agent.close();
    }
  });

  it("starts serialized steps one after another", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }], { serialize: true });
      assert.equal(g.serialize, true);
      assert.deepEqual(g.steps[1].depends_on, [1]);
      assert.equal(g.steps[1].state, "queued");
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      assert.equal(workers.length, 1);
      assert.match(workers[0].task, /查库存/);
      await finishWorker(agent, kernel, workers[0], "succeeded", "库存 34");
      const next = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      assert.equal(next.length, 2);
      assert.match(next[1].task, /查合同/);
      assert.match(next[1].task, /库存 34/);
    } finally {
      agent.close();
    }
  });

  it("holds a worker question until the user answers and replays the answer to the worker", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("协作核查", "worker-manual");
      const planRun = kernel.starts.at(-1).returned.run_id;
      kernel.pending(planRun, "start_task_group", { goal: "核查结论", steps: [{ instruction: "查库存" }, { instruction: "查合同" }] });
      await agent.poll();
      const draft = agent.snapshot().task_groups.at(-1);
      agent.groupAction(draft.id, { action: "approve", client_request_id: "approve-" + draft.id, expected_version: draft.version, autonomy: "manual" });
      await agent.poll();
      const g = agent.snapshot().task_groups.find((item) => item.id === draft.id);
      const runId = kernel.starts.find((start) => start.clientTools?.some((t) => t.name === "ask_coordinator")).returned.run_id;
      const asked = "按哪个仓库统计？\n选项：见上表";
      const call = kernel.pending(runId, "ask_coordinator", { question: asked, options: ["甲仓", "乙仓"] });
      await agent.poll();
      await agent.poll();
      assert.equal(kernel.answers.some((a) => a.input.callId === call.call_id), false);
      let group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      const asking = group.steps.find((s) => s.run_id === runId);
      assert.equal(asking.state, "waiting");
      assert.match(asking.question.body, /按哪个仓库统计/);
      assert.equal(asking.question.question, asked);
      assert.ok(group.activity.some((item) => item.body.includes("选项：甲仓 / 乙仓")));
      assert.deepEqual(asking.question.options, ["甲仓", "乙仓"]);
      assert.equal(asking.question.payload.source, "group");
      assert.equal(asking.question.payload.items[0].custom, true);
      assert.deepEqual(asking.question.payload.items[0].options, ["甲仓", "乙仓"]);
      agent.groupAction(g.id, { action: "answer", client_request_id: "answer-1", expected_version: group.version, question_id: asking.question.id, text: "甲仓" });
      await agent.poll();
      const reply = kernel.answers.find((a) => a.input.callId === call.call_id);
      assert.deepEqual(reply.input.result, { answer: "甲仓" });
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.steps.find((s) => s.run_id === runId).question, null);
      assert.throws(() => agent.groupAction(g.id, { action: "answer", client_request_id: "answer-2", expected_version: group.version, question_id: asking.question.id, text: "乙仓" }), /已经处理/);
    } finally {
      agent.close();
    }
  });

  it("holds an outbound message for another conversation until the user approves it", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }], { autonomy: "manual" });
      await agent.acceptMessages([{ text: "另一段", clientId: "other-chat" }], "c-other");
      const runId = kernel.starts.find((start) => start.clientTools?.some((t) => t.name === "propose_message")).returned.run_id;
      kernel.pending(runId, "propose_message", { body: "库存已核对", address: "conversation:c-other" });
      await agent.poll();
      await agent.poll();
      let group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound.length, 1);
      assert.equal(group.outbound[0].state, "awaiting");
      assert.equal(group.outbound[0].label, "另一段对话");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "库存已核对"), false);
      const messageId = group.outbound[0].id;
      const version = group.version;
      agent.groupAction(g.id, { action: "approve_outbound", client_request_id: "approve-out", expected_version: version, message_id: messageId });
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound.length, 0);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.conversation_id === "c-other" && bubble.body === "库存已核对"), true);
      agent.groupAction(g.id, { action: "approve_outbound", client_request_id: "approve-out", expected_version: version, message_id: messageId });
      assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "库存已核对").length, 1);
    } finally {
      agent.close();
    }
  });

  it("sends an approved external message and keeps checking or rejected receipts distinct", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.addresses = [{ id: "dsh:sess-a", label: "交付运营沟通群", accepts: { text: true, attachments: false, structured: null } }];
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }], { autonomy: "manual" });
      await agent.poll();
      const plan = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(plan.delivery_addresses[0].label, "交付运营沟通群");
      assert.equal(plan.delivery_addresses[0].id, "dsh:sess-a");
      const runId = kernel.starts.find((start) => start.clientTools?.some((t) => t.name === "propose_message")).returned.run_id;
      const workerTask = kernel.starts.find((start) => start.returned.run_id === runId).task;
      assert.match(workerTask, /交付运营沟通群/);
      assert.match(workerTask, /thread:dsh:sess-a/);
      kernel.pending(runId, "propose_message", { body: "库存已核对", address: "thread:dsh:sess-a" });
      await agent.poll();
      await agent.poll();
      let group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound[0].state, "awaiting");
      assert.equal(group.outbound[0].label, "交付运营沟通群");
      assert.equal(group.outbound[0].label.includes("dsh:"), false);
      kernel.nextAddressReceipt = { status: "checking", client_request_id: group.outbound[0].id, address_id: "dsh:sess-a" };
      await agent.submitGroupAction(g.id, { action: "approve_outbound", client_request_id: "approve-thread", expected_version: group.version, message_id: group.outbound[0].id });
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound[0].state, "checking");
      kernel.addressSends[0].receipt = { status: "accepted", client_request_id: group.outbound[0].id, address_id: "dsh:sess-a" };
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound.length, 0);
      assert.equal(kernel.addressSends.length, 1);

      kernel.pending(runId, "propose_message", { body: "合同已核对", address: "thread:dsh:sess-a", payload: { note: "表格" } });
      await agent.poll();
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.match(group.outbound[0].payload_error, /不接收结构化内容/);
      await assert.rejects(
        () => agent.submitGroupAction(g.id, { action: "approve_outbound", client_request_id: "approve-bad", expected_version: group.version, message_id: group.outbound[0].id }),
        /不接收结构化内容/,
      );

      kernel.pending(runId, "propose_message", { body: "再发一次", address: "thread:dsh:sess-a" });
      await agent.poll();
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      const rejected = group.outbound.find((item) => item.body === "再发一次");
      kernel.nextAddressReceipt = { status: "rejected", code: "address_unavailable", client_request_id: rejected.id, address_id: "dsh:sess-a" };
      await agent.submitGroupAction(g.id, { action: "approve_outbound", client_request_id: "approve-reject", expected_version: group.version, message_id: rejected.id });
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound.find((item) => item.id === rejected.id).state, "failed");

      kernel.pending(runId, "propose_message", { body: "不该发出", address: "thread:missing" });
      await agent.poll();
      await agent.poll();
      assert.match(kernel.answers.at(-1).input.error, /不能发送/);

      kernel.pending(runId, "propose_message", { body: "回执先未知", address: "thread:dsh:sess-a" });
      await agent.poll();
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      const checking = group.outbound.find((item) => item.body === "回执先未知");
      kernel.nextAddressReceipt = { status: "checking", client_request_id: checking.id, address_id: "dsh:sess-a" };
      await agent.submitGroupAction(g.id, { action: "approve_outbound", client_request_id: "approve-check", expected_version: group.version, message_id: checking.id });
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound.find((item) => item.id === checking.id).state, "checking");
      kernel.failNextAddressReceipt = new KernelRequestError(404, "not_found", "回执暂时读不到");
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound.find((item) => item.id === checking.id).state, "checking");

      kernel.pending(runId, "propose_message", { body: "格式不对", address: "thread:dsh:sess-a" });
      await agent.poll();
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      const broken = group.outbound.find((item) => item.body === "格式不对");
      kernel.failNextAddressSend = new KernelRequestError(422, "format_unsupported", "不接收");
      await agent.submitGroupAction(g.id, { action: "approve_outbound", client_request_id: "approve-422", expected_version: group.version, message_id: broken.id });
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound.find((item) => item.id === broken.id).state, "failed");
    } finally {
      agent.close();
    }
  });

  it("checks the current directory before accepting a new external proposal", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.addresses = [];
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }], { autonomy: "manual" });
      await agent.poll();
      kernel.addresses = [{ id: "dsh:sess-a", label: "交付运营沟通群", accepts: { text: true, attachments: false, structured: null } }];
      const runId = kernel.starts.find((start) => start.clientTools?.some((t) => t.name === "propose_message")).returned.run_id;
      kernel.pending(runId, "propose_message", { body: "库存已核对", address: "thread:dsh:sess-a" });
      await agent.poll();
      await agent.poll();
      const group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.outbound[0].state, "awaiting");
      assert.equal(group.outbound[0].label, "交付运营沟通群");
    } finally {
      agent.close();
    }
  });

  it("keeps the last writable address list when a later directory read fails", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.addresses = [{ id: "dsh:sess-a", label: "交付运营沟通群", accepts: { text: true, attachments: false, structured: null } }];
      await agent.postMessage("协作核查", "keep-directory");
      const runId = kernel.starts.at(-1).returned.run_id;
      kernel.pending(runId, "start_task_group", { goal: "核查结论", steps: [{ instruction: "查库存" }, { instruction: "查合同" }] });
      await agent.poll();
      let group = agent.snapshot().task_groups.at(-1);
      assert.equal(group.delivery_addresses[0].label, "交付运营沟通群");
      kernel.failNextAddressList = new KernelRequestError(502, "unavailable", "目录暂时读不到");
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === group.id);
      assert.equal(group.delivery_addresses[0].label, "交付运营沟通群");
    } finally {
      agent.close();
    }
  });

  it("tells a newly started step the current writable addresses", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.addresses = [];
      await agent.poll();
      kernel.addresses = [{ id: "dsh:sess-a", label: "交付运营沟通群", accepts: { text: true, attachments: false, structured: null } }];
      await agent.createGroup({
        conversation_id: "c-manual-address",
        client_request_id: "manual-address",
        executor_id: "inst-a",
        goal: "核查结论",
        steps: [{ executor_id: "inst-b", instruction: "查库存" }, { executor_id: "inst-a", instruction: "查合同" }],
      });
      await agent.poll();
      const worker = kernel.starts.find((start) => start.clientTools?.some((tool) => tool.name === "propose_message"));
      assert.match(worker.task, /交付运营沟通群/);
      assert.match(worker.task, /thread:dsh:sess-a/);
    } finally {
      agent.close();
    }
  });

  it("asks where to deliver after the user rejects the external final answer", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.addresses = [{ id: "dsh:sess-a", label: "交付运营沟通群", accepts: { text: true, attachments: false, structured: null } }];
      await agent.postMessage("协作核查", "deliver-thread");
      const runId = kernel.starts.at(-1).returned.run_id;
      kernel.pending(runId, "start_task_group", { goal: "核查结论", steps: [{ instruction: "查库存" }, { instruction: "查合同" }] });
      await agent.poll();
      let group = agent.snapshot().task_groups.at(-1);
      await agent.submitGroupAction(group.id, {
        action: "approve",
        client_request_id: "approve-deliver",
        expected_version: group.version,
        autonomy: "manual",
        deliver_to: "thread:dsh:sess-a",
      });
      await agent.poll();
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await finishWorker(agent, kernel, workers[0], "succeeded", "库存 34");
      await finishWorker(agent, kernel, workers[1], "succeeded", "合同齐全");
      const summary = kernel.starts.find((start) => start.task.includes("综合交付"));
      kernel.complete(summary.returned.run_id, "库存和合同都已核对");
      await agent.poll();
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === group.id);
      const delivery = group.outbound.find((item) => item.label === "交付运营沟通群");
      assert.equal(delivery.state, "awaiting");
      assert.equal(group.phase, "synthesizing");
      await agent.submitGroupAction(group.id, {
        action: "reject_outbound",
        client_request_id: "reject-final",
        expected_version: group.version,
        message_id: delivery.id,
      });
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === group.id);
      assert.equal(group.phase, "needs_decision");
      assert.equal(group.delivery_blocked, true);
      await agent.submitGroupAction(group.id, {
        action: "redeliver",
        client_request_id: "redeliver-origin",
        expected_version: group.version,
        deliver_to: "",
      });
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === group.id);
      assert.equal(["delivered", "partial"].includes(group.phase), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("库存和合同都已核对")), true);
    } finally {
      agent.close();
    }
  });

  it("still delivers to the chosen address after it leaves the directory snapshot", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.addresses = [{ id: "dsh:sess-a", label: "交付运营沟通群", accepts: { text: true, attachments: false, structured: null } }];
      await agent.postMessage("协作核查", "deliver-after-directory");
      const runId = kernel.starts.at(-1).returned.run_id;
      kernel.pending(runId, "start_task_group", { goal: "核查结论", steps: [{ instruction: "查库存" }, { instruction: "查合同" }] });
      await agent.poll();
      let group = agent.snapshot().task_groups.at(-1);
      await agent.submitGroupAction(group.id, {
        action: "approve",
        client_request_id: "approve-chosen",
        expected_version: group.version,
        autonomy: "manual",
        deliver_to: "thread:dsh:sess-a",
      });
      await agent.poll();
      kernel.addresses = [];
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await finishWorker(agent, kernel, workers[0], "succeeded", "库存 34");
      await finishWorker(agent, kernel, workers[1], "succeeded", "合同齐全");
      const summary = kernel.starts.find((start) => start.task.includes("综合交付"));
      kernel.complete(summary.returned.run_id, "库存和合同都已核对");
      await agent.poll();
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === group.id);
      const delivery = group.outbound.find((item) => item.body.includes("库存和合同都已核对"));
      assert.equal(delivery.state, "awaiting");
      await agent.submitGroupAction(group.id, {
        action: "approve_outbound",
        client_request_id: "approve-chosen-final",
        expected_version: group.version,
        message_id: delivery.id,
      });
      group = agent.snapshot().task_groups.find((item) => item.id === group.id);
      assert.equal(kernel.addressSends.at(-1).addressId, "dsh:sess-a");
      assert.equal(["delivered", "partial", "synthesizing"].includes(group.phase), true);
    } finally {
      agent.close();
    }
  });

  async function waitForStart(agent, kernel, predicate) {
    for (let i = 0; i < 8; i++) {
      const found = kernel.starts.find(predicate);
      if (found) return found;
      await agent.poll();
    }
    throw new Error("coordinator run did not start");
  }

  it("does not wake the coordinator for successful worker results", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      assert.equal(g.autonomy, "assisted");
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      kernel.pending(workers[0].returned.run_id, "report_result", { outcome: "succeeded", summary: "库存 34" });
      await agent.poll();
      kernel.runs.get(workers[0].returned.run_id).pending_calls = [];
      kernel.complete(workers[0].returned.run_id, "");
      kernel.complete(workers[1].returned.run_id, "合同齐全");
      await agent.poll();
      await agent.poll();
      assert.equal(kernel.starts.some((start) => start.clientTools?.some((t) => t.name === "answer_worker")), false);
    } finally {
      agent.close();
    }
  });

  it("lets the coordinator answer a worker question", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const asked = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      const runId = kernel.starts.find((start) => start.clientTools?.some((t) => t.name === "ask_coordinator")).returned.run_id;
      const call = kernel.pending(runId, "ask_coordinator", { question: "按哪个仓库统计？" });
      await agent.poll();
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "answer_worker"));
      assert.match(coordinator.task, /按哪个仓库统计/);
      const question = agent.snapshot().task_groups.find((item) => item.id === asked.id).steps.find((s) => s.run_id === runId).question;
      kernel.pending(coordinator.returned.run_id, "answer_worker", { question_id: question.id, answer: "甲仓", reason: "目标写的是甲仓" });
      await agent.poll();
      await agent.poll();
      assert.deepEqual(kernel.answers.find((a) => a.input.callId === call.call_id).input.result, { answer: "甲仓" });
      assert.equal(agent.snapshot().task_groups.find((item) => item.id === asked.id).steps.find((s) => s.run_id === runId).question, null);
    } finally {
      agent.close();
    }
  });

  it("retries a failed step once and opens a gate when the coordinator asks again", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      kernel.pending(workers[0].returned.run_id, "report_result", { outcome: "failed", summary: "库存接口超时" });
      await agent.poll();
      kernel.runs.get(workers[0].returned.run_id).pending_calls = [];
      kernel.complete(workers[0].returned.run_id, "");
      await agent.poll();
      await agent.poll();
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "retry_step"));
      kernel.pending(coordinator.returned.run_id, "retry_step", { step: 1, reason: "同一执行器再试一次" });
      await agent.poll();
      const retriedGroup = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.ok(retriedGroup.activity.some((item) => item.at && item.body.includes("步骤 1 失败，已重试：同一执行器再试一次")));
      assert.ok(retriedGroup.activity.some((item) => item.body.includes("步骤 1 未完成：库存接口超时")));
      kernel.complete(coordinator.returned.run_id, "已重试");
      await agent.poll();
      await agent.poll();
      const retried = kernel.starts.filter((start) => start.task.includes("查库存") && start.clientTools?.some((t) => t.name === "report_result")).at(-1);
      assert.match(retried.task, /查库存/);
      assert.notEqual(retried.returned.run_id, workers[0].returned.run_id);
      kernel.pending(retried.returned.run_id, "report_result", { outcome: "failed", summary: "仍然超时" });
      await agent.poll();
      kernel.runs.get(retried.returned.run_id).pending_calls = [];
      kernel.complete(retried.returned.run_id, "");
      kernel.complete(workers[1].returned.run_id, "合同齐全");
      await agent.poll();
      await agent.poll();
      const second = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "retry_step")).at(-1);
      kernel.pending(second.returned.run_id, "retry_step", { step: 1, reason: "再试一次" });
      await agent.poll();
      const group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.gate.options[0], "按建议重试");
      assert.equal(group.gate.payload.source, "group");
      assert.equal(group.gate.payload.title, "需要你决定");
      assert.equal(group.gate.payload.items[0].emphasized, "按建议重试");
      assert.deepEqual(group.gate.payload.items[0].options, ["按建议重试", "暂不处理"]);
      agent.groupAction(g.id, { action: "resolve_gate", client_request_id: "gate-1", expected_version: group.version, gate_id: group.gate.id, resolution: "按建议重试" });
      await agent.poll();
      assert.equal(agent.snapshot().task_groups.find((item) => item.id === g.id).gate, null);
      assert.equal(kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result") && start.task.includes("查库存")).length, 3);
    } finally {
      agent.close();
    }
  });

  it("keeps an assisted group running while the coordinator can still handle a failure", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await finishWorker(agent, kernel, workers[0], "failed", "库存接口超时");
      let group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.phase, "running");
      assert.equal(group.holds_user, true);
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "retry_step"));
      kernel.pending(coordinator.returned.run_id, "finish_turn", { note: "先不重试" });
      await agent.poll();
      kernel.complete(coordinator.returned.run_id, "先不重试");
      await agent.poll();
      await agent.poll();
      group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.holds_user, false);
      assert.equal(group.phase, "needs_decision");
    } finally {
      agent.close();
    }
  });

  it("lets the coordinator take a worker question before asking the user", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      const runId = kernel.starts.find((start) => start.clientTools?.some((t) => t.name === "ask_coordinator")).returned.run_id;
      kernel.pending(runId, "ask_coordinator", { question: "按哪个仓库统计？" });
      await agent.poll();
      await agent.poll();
      const group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      const asking = group.steps.find((s) => s.run_id === runId);
      assert.equal(asking.state, "waiting");
      assert.equal(group.holds_user, true);
      assert.equal(group.phase, "running");
    } finally {
      agent.close();
    }
  });

  it("lets the coordinator follow up a finished step on the same chain when the executor can continue", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [
        { instruction: "查库存", executor_id: "inst-b" },
        { instruction: "查合同", executor_id: "inst-a" },
      ]);
      const first = kernel.starts.find((start) => start.task.includes("查库存") && start.clientTools?.some((t) => t.name === "report_result"));
      const second = kernel.starts.find((start) => start.task.includes("查合同") && start.clientTools?.some((t) => t.name === "report_result"));
      await finishWorker(agent, kernel, first, "succeeded", "库存 34");
      await finishWorker(agent, kernel, second, "failed", "合同接口超时");
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "follow_up"));
      kernel.pending(coordinator.returned.run_id, "follow_up", { step: 1, instruction: "补上仓库名称", reason: "结果缺少仓库" });
      await agent.poll();
      await agent.poll();
      const follow = kernel.starts.filter((start) => start.task.includes("本次跟进") && start.clientTools?.some((t) => t.name === "report_result")).at(-1);
      assert.equal(follow.continue, true);
      assert.equal(follow.chainId, first.chainId);
      assert.match(follow.task, /补上仓库名称/);
      assert.match(follow.task, /库存 34/);
      assert.match(follow.task, /不要写入。不要自己外发或委派工作/);
      assert.match(follow.task, /只能调用 propose_message/);
      assert.equal(agent.snapshot().task_groups.find((item) => item.id === g.id).steps[0].state, "running");
    } finally {
      agent.close();
    }
  });

  it("opens a gate when assisted coordination asks to add a step", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await finishWorker(agent, kernel, workers[0], "failed", "库存接口超时");
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "add_task"));
      kernel.pending(coordinator.returned.run_id, "add_task", { instruction: "核对发票", reason: "还缺发票" });
      await agent.poll();
      const group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.gate.options[0], "新增这个步骤");
      agent.groupAction(g.id, { action: "resolve_gate", client_request_id: "add-1", expected_version: group.version, gate_id: group.gate.id, resolution: "新增这个步骤" });
      await agent.poll();
      const updated = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(updated.gate, null);
      assert.equal(updated.steps.filter((s) => s.key !== "__summary").length, 3);
      assert.equal(updated.steps.some((s) => s.instruction === "核对发票"), true);
    } finally {
      agent.close();
    }
  });

  it("holds the summary in auto mode until the coordinator reviews the finished batch", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }], { autonomy: "auto" });
      assert.equal(g.autonomy, "auto");
      assert.equal(g.max_starts, 16);
      assert.equal(g.max_added, 2);
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await finishWorker(agent, kernel, workers[0], "succeeded", "库存 34");
      await finishWorker(agent, kernel, workers[1], "succeeded", "合同齐全");
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "follow_up"));
      assert.equal(kernel.starts.some((start) => start.task.includes("综合交付")), false);
      kernel.pending(coordinator.returned.run_id, "finish_turn", { note: "可以汇总" });
      await agent.poll();
      kernel.complete(coordinator.returned.run_id, "可以汇总");
      await agent.poll();
      await agent.poll();
      assert.equal(kernel.starts.some((start) => start.task.includes("综合交付") && start.task.includes("库存 34")), true);
    } finally {
      agent.close();
    }
  });

  it("lets auto coordination add a step and retry a failure more than once", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }], { autonomy: "auto", max_added: 1 });
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await finishWorker(agent, kernel, workers[0], "failed", "库存接口超时");
      const first = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "retry_step"));
      kernel.pending(first.returned.run_id, "retry_step", { step: 1, reason: "再试一次" });
      await agent.poll();
      kernel.complete(first.returned.run_id, "已重试");
      await agent.poll();
      await agent.poll();
      const retried = kernel.starts.filter((start) => start.task.includes("查库存") && start.clientTools?.some((t) => t.name === "report_result")).at(-1);
      await finishWorker(agent, kernel, retried, "failed", "仍然超时");
      kernel.complete(workers[1].returned.run_id, "合同齐全");
      await agent.poll();
      const second = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "retry_step")).at(-1);
      kernel.pending(second.returned.run_id, "retry_step", { step: 1, reason: "预算内再试" });
      await agent.poll();
      assert.equal(agent.snapshot().task_groups.find((item) => item.id === g.id).gate, null);
      kernel.complete(second.returned.run_id, "再次重试");
      await agent.poll();
      await agent.poll();
      assert.equal(kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result") && start.task.includes("查库存")).length, 3);
      const third = kernel.starts.filter((start) => start.task.includes("查库存") && start.clientTools?.some((t) => t.name === "report_result")).at(-1);
      await finishWorker(agent, kernel, third, "succeeded", "库存 34");
      await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "add_task") && start.returned.run_id !== first.returned.run_id && start.returned.run_id !== second.returned.run_id);
      const review = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "add_task")).at(-1);
      assert.equal(kernel.starts.some((start) => start.task.includes("综合交付")), false);
      kernel.pending(review.returned.run_id, "add_task", { instruction: "核对发票", reason: "补一张发票" });
      await agent.poll();
      await agent.poll();
      const updated = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(updated.gate, null);
      assert.equal(updated.steps.some((s) => s.instruction === "核对发票"), true);
    } finally {
      agent.close();
    }
  });

  async function failFirstFinishSecond(agent, kernel, workers) {
    kernel.pending(workers[0].returned.run_id, "report_result", { outcome: "failed", summary: "库存接口超时" });
    kernel.pending(workers[1].returned.run_id, "report_result", { outcome: "succeeded", summary: "合同齐全" });
    await agent.poll();
    for (const w of workers) {
      kernel.runs.get(w.returned.run_id).pending_calls = [];
      kernel.complete(w.returned.run_id, "");
    }
    await agent.poll();
  }

  it("lets auto coordination deliver partially inside the approved scope while the group stays running", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }], { autonomy: "auto", allow_partial: true });
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await failFirstFinishSecond(agent, kernel, workers);
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "finalize"));
      assert.equal(agent.snapshot().task_groups.find((item) => item.id === g.id).phase, "running");
      const call = kernel.pending(coordinator.returned.run_id, "finalize", { partial: true, reason: "库存接口持续超时" });
      await agent.poll();
      assert.deepEqual(kernel.answers.find((a) => a.input.callId === call.call_id).input.result, { status: "partial" });
      const group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.gate, null);
      assert.ok(group.activity.some((item) => item.body.includes("协调者部分交付：库存接口持续超时")));
      kernel.complete(coordinator.returned.run_id, "已部分交付");
      await agent.poll();
      await agent.poll();
      assert.equal(kernel.starts.some((start) => start.task.includes("综合交付") && start.task.includes("合同齐全")), true);
    } finally {
      agent.close();
    }
  });

  it("asks the coordinator for partial when it requests a summary with a step still missing", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }], { autonomy: "auto", allow_partial: true });
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await failFirstFinishSecond(agent, kernel, workers);
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "finalize"));
      const call = kernel.pending(coordinator.returned.run_id, "finalize", { reason: "可以汇总了" });
      await agent.poll();
      assert.match(kernel.answers.find((a) => a.input.callId === call.call_id).input.error, /partial/);
      const group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.equal(group.gate, null);
      assert.equal(kernel.starts.some((start) => start.task.includes("综合交付")), false);
    } finally {
      agent.close();
    }
  });

  it("opens a partial gate in assisted mode and delivers after the user agrees", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const g = await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      const workers = kernel.starts.filter((start) => start.clientTools?.some((t) => t.name === "report_result"));
      await failFirstFinishSecond(agent, kernel, workers);
      const coordinator = await waitForStart(agent, kernel, (start) => start.clientTools?.some((t) => t.name === "finalize"));
      kernel.pending(coordinator.returned.run_id, "finalize", { partial: true, reason: "库存接口持续超时" });
      await agent.poll();
      const group = agent.snapshot().task_groups.find((item) => item.id === g.id);
      assert.deepEqual(group.gate.options, ["用已有结果汇总", "暂不处理"]);
      agent.groupAction(g.id, { action: "resolve_gate", client_request_id: "partial-1", expected_version: group.version, gate_id: group.gate.id, resolution: "用已有结果汇总" });
      await agent.poll();
      assert.equal(kernel.starts.some((start) => start.task.includes("综合交付") && start.task.includes("合同齐全")), true);
    } finally {
      agent.close();
    }
  });

  it("rejects worker tools from runs that did not declare them", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await approvedGroup(agent, kernel, [{ instruction: "查库存" }, { instruction: "查合同" }]);
      const front = kernel.starts[0].returned.run_id;
      kernel.pending(front, "report_result", { outcome: "succeeded", summary: "越权" });
      await agent.poll();
      assert.match(kernel.answers.at(-1).input.error, /unknown tool|没有声明/);
    } finally {
      agent.close();
    }
  });

  it("rechecks the executor catalog on approval and keeps an offline plan editable", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.postMessage("请多人协作", "offline-draft");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pending(runId, "start_task_group", {
        goal: "核对进度",
        steps: [{ instruction: "库存" }, { instruction: "合同" }],
      });
      await agent.poll();
      const group = agent.snapshot().task_groups[0];
      const db = new (require("node:sqlite").DatabaseSync)(join(dataDir, "agent.db"));
      try {
        assert.throws(
          () =>
            db
              .prepare(
                `INSERT INTO group_attempts
          (group_id,step_key,attempt_no,task_id,executor_id,spec_snapshot_json,created_at)
          VALUES (?,'step1',1,'unapproved','inst-a','{}','test')`,
              )
              .run(group.id),
          /task group not approved/,
        );
      } finally {
        db.close();
      }
      const choices = await kernel.listExecutors();
      kernel.listExecutors = async () => [choices[0]];
      const action = { action: "approve", expected_version: group.version, client_request_id: "offline" };
      await assert.rejects(agent.submitGroupAction(group.id, action), /执行器不可用/);
      assert.equal(agent.snapshot().task_groups[0].phase, "awaiting_approval");
      assert.equal(kernel.starts.length, 1);
      kernel.listExecutors = async () => choices;
      await agent.submitGroupAction(group.id, action);
      await agent.poll();
      assert.equal(kernel.starts.length, 3);
    } finally {
      agent.close();
    }
  });

  it("starts one background task when a start_task result is replayed after restart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("帮我处理", "task-replay");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pending(runId, "start_task", { title: "汇总", instruction: "阅读对话" });
    await agent.poll();
    assert.equal(kernel.starts.length, 2);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(kernel.starts.length, 2);
    assert.equal(restarted.snapshot().tasks.filter((task) => task.title === "汇总").length, 1);
    restarted.close();
  });

  it("shows a reply that contains a NOTE heading as written", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    const reply = "这里是建议。\n\nNOTE\n内部记录";
    await agent.postMessage("看看", "recover-c1");
    const runId = kernel.starts[0].returned.run_id;
    kernel.complete(runId, reply);
    await agent.poll();
    agent.close();
    const reopened = new PersonalAgent({ dataDir, kernel });
    await reopened.start();
    assert.equal(reopened.snapshot().bubbles.filter((item) => item.body === reply).length, 1);
    reopened.close();
    const again = new PersonalAgent({ dataDir, kernel });
    await again.start();
    assert.equal(again.snapshot().bubbles.filter((item) => item.body === reply).length, 1);
    assert.equal(kernel.starts.length, 1);
    again.close();
  });

  it("shows three messages immediately and answers them in order", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("一", "c1");
      await agent.postMessage("二", "c2");
      await agent.postMessage("三", "c3");
      const users = agent.snapshot().bubbles.filter((bubble) => bubble.role === "user");
      assert.deepEqual(users.map((bubble) => bubble.body), ["一", "二", "三"]);
      assert.equal(users[0].note, null);
      assert.equal(users[1].note, "这一轮结束后接着处理");
      assert.equal(users[2].note, "这一轮结束后接着处理");
      assert.equal(kernel.starts.length, 1);
      assert.match(kernel.starts[0].task, /一/);
      assert.equal(kernel.starts[0].task.includes("\n二"), false);

      kernel.complete(kernel.starts[0].returned.run_id, "收到一");
      await agent.poll();
      kernel.complete(kernel.starts[1].returned.run_id, "收到二");
      await agent.poll();
      kernel.complete(kernel.starts[2].returned.run_id, "收到三");
      await agent.poll();
      const replies = agent.snapshot().bubbles.filter((bubble) => bubble.body.startsWith("收到"));
      assert.deepEqual(replies.map((bubble) => bubble.body), ["收到一", "收到二", "收到三"]);
      assert.deepEqual(kernel.starts.map((start) => start.chainId), [
        kernel.starts[0].chainId,
        kernel.starts[0].chainId,
        kernel.starts[0].chainId,
      ]);
    } finally {
      agent.close();
    }
  });

  it("continues the same session, then opens a fresh chain after 4am", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    let now = new Date("2026-12-15T19:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => now,
      timeZone: "Asia/Shanghai",
    });
    await agent.start();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("一", "c1");
      kernel.complete(kernel.starts[0].returned.run_id, "收到一");
      await agent.poll();
      await agent.postMessage("二", "c2");
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].continue, true);
      assert.equal(kernel.starts[1].chainId, kernel.starts[0].chainId);
      assert.equal(kernel.starts[1].task.includes("# 你的角色"), false);
      assert.equal(kernel.starts[1].task.includes("二"), true);
      kernel.complete(kernel.starts[1].returned.run_id, "收到二");
      await agent.poll();
      now = new Date("2026-12-15T21:00:00.000Z");
      await agent.postMessage("三", "c3");
      assert.equal(kernel.starts.length, 3);
      assert.equal(kernel.starts[2].continue, undefined);
      assert.notEqual(kernel.starts[2].chainId, kernel.starts[1].chainId);
      assert.equal(kernel.starts[2].task.includes("# 你的角色"), true);
      assert.equal(kernel.starts[1].context, undefined);
      assert.equal(kernel.starts[2].context.type, "assistant_context");
      assert.deepEqual(kernel.starts[2].context.conversation.messages.map((item) => item.text), ["一", "收到一", "二", "收到二"]);
      assert.equal(kernel.starts[2].task.includes("收到一"), false);
      assert.equal(kernel.starts[2].task.match(/三/g).length, 1);
    } finally {
      agent.close();
    }
  });

  it("sends memory to a continued session only after it changes", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.saveMemory({ rules: "先给结论" });
      await agent.postMessage("一", "c1");
      assert.match(kernel.starts[0].task, /# 规则\n一直遵守：\n先给结论/);
      assert.match(kernel.starts[0].task, /# 工具/);
      kernel.complete(kernel.starts[0].returned.run_id, "收到一");
      await agent.poll();
      await agent.postMessage("二", "c2");
      assert.equal(kernel.starts[1].context, undefined);
      assert.equal(kernel.starts[1].task.includes("先给结论"), false);
      kernel.complete(kernel.starts[1].returned.run_id, "收到二");
      await agent.poll();
      await agent.saveMemory({ rules: "先给结论\n用中文" });
      await agent.postMessage("三", "c3");
      assert.equal(kernel.starts[2].continue, true);
      assert.equal(kernel.starts[2].context, undefined);
      assert.match(kernel.starts[2].task, /^# 记忆已更新\n/);
      assert.match(kernel.starts[2].task, /# 规则\n一直遵守：\n先给结论\n用中文/);
      assert.equal(kernel.starts[2].task.includes("# 工具"), false);
    } finally {
      agent.close();
    }
  });

  it("keeps each conversation on its own chain and context, and returns a reply to where it was asked", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.acceptMessages([{ text: "甲一", clientId: "a1" }], "c-alpha");
      await agent.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "收到甲一");
      await agent.poll();
      await agent.acceptMessages([{ text: "乙一", clientId: "b1" }], "c-beta");
      await agent.poll();
      assert.notEqual(kernel.starts[1].chainId, kernel.starts[0].chainId);
      assert.equal(kernel.starts[1].continue, undefined);
      assert.equal(JSON.stringify(kernel.starts[1].context ?? null).includes("甲一"), false);
      kernel.complete(kernel.starts[1].returned.run_id, "收到乙一");
      await agent.poll();

      await agent.acceptMessages([{ text: "甲二", clientId: "a2" }], "c-alpha");
      await agent.poll();
      assert.equal(kernel.starts[2].chainId, kernel.starts[0].chainId);
      assert.equal(kernel.starts[2].continue, true);
      await agent.activateConversation("c-beta");
      kernel.complete(kernel.starts[2].returned.run_id, "收到甲二");
      await agent.poll();

      const snapshot = agent.snapshot();
      const placed = (body) => snapshot.bubbles.find((bubble) => bubble.body === body).conversation_id;
      assert.equal(placed("收到甲一"), "c-alpha");
      assert.equal(placed("收到乙一"), "c-beta");
      assert.equal(placed("收到甲二"), "c-alpha");
      assert.equal(snapshot.active_conversation, "c-beta");
      assert.deepEqual(snapshot.conversations.map((item) => item.id).sort(), ["c-alpha", "c-beta"]);
      assert.equal(snapshot.conversations.find((item) => item.id === "c-alpha").title, "甲一");
    } finally {
      agent.close();
    }
  });

  it("keeps each conversation on its own Agent across switches and restarts", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let closed = false;
    try {
      await agent.switchExecutor("inst-b", "c-alpha");
      await agent.acceptMessages([{ text: "甲一", clientId: "a1" }], "c-alpha");
      await agent.poll();
      assert.equal(kernel.starts[0].executorId, "inst-b");
      kernel.complete(kernel.starts[0].returned.run_id, "收到甲一");
      await agent.poll();

      await agent.switchExecutor("inst-a", "c-beta");
      await agent.acceptMessages([{ text: "乙一", clientId: "b1" }], "c-beta");
      await agent.poll();
      assert.equal(kernel.starts[1].executorId, "inst-a");
      kernel.complete(kernel.starts[1].returned.run_id, "收到乙一");
      await agent.poll();

      await agent.activateConversation("c-alpha");
      assert.equal(agent.snapshot().executor_id, "inst-b");
      await agent.acceptMessages([{ text: "甲二", clientId: "a2" }], "c-alpha");
      await agent.poll();
      assert.equal(kernel.starts[2].executorId, "inst-b");
      assert.equal(kernel.starts[2].chainId, kernel.starts[0].chainId);
      assert.equal(kernel.starts[2].continue, true);
      assert.equal(agent.snapshot().bubbles.some((bubble) =>
        bubble.kind === "handover" && bubble.conversation_id === "c-alpha" && bubble.body.includes("DSH")), false);
      kernel.complete(kernel.starts[2].returned.run_id, "收到甲二");
      await agent.poll();

      await agent.activateConversation("c-beta");
      assert.equal(agent.snapshot().executor_id, "inst-a");
      agent.close();
      closed = true;

      const restarted = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
      await restarted.start();
      try {
        assert.equal(restarted.snapshot().executor_id, "inst-a");
        await restarted.activateConversation("c-alpha");
        assert.equal(restarted.snapshot().executor_id, "inst-b");
        await restarted.acceptMessages([{ text: "甲三", clientId: "a3" }], "c-alpha");
        await restarted.poll();
        assert.equal(kernel.starts[3].executorId, "inst-b");
        assert.equal(kernel.starts[3].chainId, kernel.starts[0].chainId);
      } finally {
        restarted.close();
      }
    } finally {
      if (!closed) agent.close();
    }
  });

  it("picks the Agent of a new conversation without changing the one it came from", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b", "c-alpha");
      await agent.acceptMessages([{ text: "甲一", clientId: "a1" }], "c-alpha");
      await agent.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "收到甲一");
      await agent.poll();

      await agent.switchExecutor("inst-a", "c-fresh");
      await agent.activateConversation("c-alpha");
      assert.equal(agent.snapshot().executor_id, "inst-b");
      await agent.acceptMessages([{ text: "新对话", clientId: "f1" }], "c-fresh");
      await agent.poll();
      assert.equal(kernel.starts[1].executorId, "inst-a");
      assert.notEqual(kernel.starts[1].chainId, kernel.starts[0].chainId);
    } finally {
      agent.close();
    }
  });

  it("adopts history written before conversations into one default conversation", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const first = new PersonalAgent({ dataDir, kernel });
    await first.start();
    await first.postMessage("旧消息", "old-1");
    kernel.complete(kernel.starts[0].returned.run_id, "旧回答");
    await first.poll();
    first.close();
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.exec("UPDATE bubbles SET conversation_id = NULL; DELETE FROM conversations; DELETE FROM meta WHERE key = 'active_conversation'");
    db.close();
    const second = new PersonalAgent({ dataDir, kernel });
    await second.start();
    try {
      const snapshot = second.snapshot();
      assert.equal(snapshot.active_conversation, "c-default");
      assert.deepEqual(snapshot.conversations.map((item) => item.title), ["旧消息"]);
      const old = snapshot.bubbles.filter((bubble) => bubble.body === "旧消息" || bubble.body === "旧回答");
      assert.deepEqual(old.map((bubble) => bubble.conversation_id), ["c-default", "c-default"]);
    } finally {
      second.close();
    }
  });

  it("renames, archives and rejects unknown conversations", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.acceptMessages([{ text: "第一句", clientId: "r1" }], "c-named");
      await agent.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "好");
      await agent.poll();
      await agent.renameConversation("c-named", "  周报\n 草稿 ");
      assert.equal(agent.snapshot().conversations[0].title, "周报 草稿");
      await agent.archiveConversation("c-named");
      assert.equal(agent.snapshot().conversations.some((item) => item.id === "c-named"), false);
      await assert.rejects(() => agent.activateConversation("../etc"), /对话不存在/);
      await assert.rejects(() => agent.acceptMessages([{ text: "越界", clientId: "r2" }], "../etc"), /对话不存在/);
      await assert.rejects(() => agent.renameConversation("c-missing", "x"), /对话不存在/);
    } finally {
      agent.close();
    }
  });

  it("warms a non-resumable executor with bounded prior conversation, excluding later queued messages", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("上下文标记", "warm-1");
      kernel.complete(kernel.starts[0].returned.run_id, "先前回答");
      await agent.poll();
      await agent.acceptMessages([{ text: "当前问题", clientId: "warm-2" }, { text: "以后再问", clientId: "warm-3" }]);
      await agent.poll();
      const instruction = kernel.starts[1].task;
      const messages = kernel.starts[1].context.conversation.messages.map((item) => item.text);
      assert.deepEqual(messages, ["上下文标记", "先前回答"]);
      assert.equal(instruction.includes("上下文标记"), false);
      assert.equal(instruction.includes("先前回答"), false);
      assert.equal(instruction.includes("以后再问"), false);
      assert.equal(JSON.stringify(kernel.starts[1].context).includes("以后再问"), false);
      assert.equal(instruction.match(/当前问题/g).length, 1);
    } finally {
      agent.close();
    }
  });

  it("sends a follow-up into the running turn when the executor can take input", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("一", "c1");
      await agent.postMessage("二", "c2");
      assert.equal(kernel.starts.length, 1);
      assert.equal(kernel.inputs.length, 1);
      assert.equal(kernel.inputs[0].text, "二");
      assert.equal(kernel.inputs[0].runId, kernel.starts[0].returned.run_id);
      const second = agent.snapshot().bubbles.find((bubble) => bubble.body === "二");
      assert.equal(second.turn_state, "done");
      assert.equal(second.note, null);
      await agent.poll();
      assert.equal(kernel.inputs.length, 1);
      kernel.steerStatus = "checking";
      await agent.postMessage("三", "c3");
      assert.equal(kernel.inputs.length, 2);
      const third = agent.snapshot().bubbles.find((bubble) => bubble.body === "三");
      assert.equal(third.turn_state, "held");
      assert.equal(third.note, "正在核对");
      await agent.poll();
      assert.equal(kernel.inputs.length, 2);
      kernel.complete(kernel.starts[0].returned.run_id, "收到");
      await agent.poll();
      assert.equal(kernel.starts.length, 1);
    } finally {
      agent.close();
    }
  });

  it("does not steer a new message into the previous executor after a switch", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("一", "route-b");
      const liveId = kernel.starts[0].returned.run_id;
      await agent.switchExecutor("inst-a");
      await agent.postMessage("二", "route-a");
      assert.equal(kernel.inputs.length, 0);
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].executorId, "inst-a");
      assert.notEqual(kernel.starts[1].chainId, kernel.starts[0].chainId);
      assert.match(kernel.starts[1].task, /二/);
      const started = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "route-a");
      assert.equal(started.turn_state, "running");
      assert.equal(started.target_executor_id, "inst-a");
      kernel.complete(liveId, "收到");
      await agent.poll();
      assert.equal(kernel.inputs.length, 0);
      assert.equal(kernel.starts.length, 2);
    } finally {
      agent.close();
    }
  });

  it("opens a new chain when the saved executor goes offline", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("先在 B", "auto-b");
      const first = kernel.starts[0];
      kernel.complete(first.returned.run_id, "收到");
      await agent.poll();
      const available = kernel.listExecutors.bind(kernel);
      kernel.listExecutors = async () => (await available()).filter((item) => item.id !== "inst-b");
      await agent.poll();
      assert.equal(agent.snapshot().executor_id, "inst-a");
      await agent.postMessage("改到 A", "auto-a");
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].executorId, "inst-a");
      assert.notEqual(kernel.starts[1].chainId, first.chainId);
    } finally {
      agent.close();
    }
  });

  it("lets a later message run while an earlier executor stays offline", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let closed = false;
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("B 在跑", "offline-live");
      const liveId = kernel.starts[0].returned.run_id;
      await agent.switchExecutor("inst-a");
      const available = kernel.listExecutors.bind(kernel);
      kernel.listExecutors = async () => (await available()).filter((item) => item.id !== "inst-a");
      await agent.acceptMessage("给 A", "offline-a");
      await agent.poll();
      kernel.complete(liveId, "收到");
      await agent.poll();
      const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "offline-a");
      assert.equal(waiting.turn_state, "pending");
      assert.equal(waiting.waiting_reason, "executor_offline");
      assert.match(waiting.note, /原来的执行器暂时不在/);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "还没有能对话的执行器"), false);
      await agent.postMessage("给 B", "offline-b");
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].executorId, "inst-b");
      assert.match(kernel.starts[1].task, /给 B/);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "offline-a").turn_state, "pending");
      agent.close();
      closed = true;

      const restarted = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
      await restarted.start();
      kernel.complete(kernel.starts[1].returned.run_id, "收到 B");
      await restarted.poll();
      await restarted.postMessage("B 再一句", "offline-b2");
      assert.equal(kernel.starts.at(-1).executorId, "inst-b");
      kernel.complete(kernel.starts.at(-1).returned.run_id, "收到 B2");
      await restarted.poll();
      assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "offline-a").turn_state, "pending");
      const held = restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "offline-a");
      await restarted.retargetQueued(held.id);
      assert.equal(kernel.starts.at(-1).executorId, "inst-b");
      assert.match(kernel.starts.at(-1).task, /给 A/);
      restarted.close();
    } finally {
      if (!closed) agent.close();
    }
  });

  it("cancels a queued message whose executor is offline", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("B 在跑", "cancel-live");
      const liveId = kernel.starts[0].returned.run_id;
      await agent.switchExecutor("inst-a");
      const available = kernel.listExecutors.bind(kernel);
      kernel.listExecutors = async () => (await available()).filter((item) => item.id !== "inst-a");
      await agent.acceptMessage("给 A", "cancel-a");
      await agent.poll();
      kernel.complete(liveId, "收到");
      await agent.poll();
      const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "cancel-a");
      await agent.cancelQueued(waiting.id);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "cancel-a").turn_state, "cancelled");
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "cancel-a").note, "已取消");
      await agent.postMessage("给 B", "cancel-b");
      assert.equal(kernel.starts.at(-1).executorId, "inst-b");
      assert.equal(kernel.starts.some((item) => String(item.task).includes("给 A")), false);
      const context = kernel.starts.at(-1).context;
      assert.equal(JSON.stringify(context ?? null).includes("给 A"), false);
    } finally {
      agent.close();
    }
  });

  it("keeps a cancelled message out of another executor's context", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const available = kernel.listExecutors.bind(kernel);
      kernel.listExecutors = async () => (await available()).filter((item) => item.id !== "inst-a");
      await agent.acceptMessage("不要带上的正文", "cancel-context");
      await agent.poll();
      const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "cancel-context");
      assert.equal(waiting.turn_state, "pending");
      kernel.listExecutors = available;
      await agent.cancelQueued(waiting.id);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "cancel-context").turn_state, "cancelled");
      await agent.switchExecutor("inst-b");
      await agent.postMessage("给 B", "context-b");
      const started = kernel.starts.at(-1);
      assert.equal(started.executorId, "inst-b");
      assert.equal(JSON.stringify(started.context ?? null).includes("不要带上的正文"), false);
      assert.equal(JSON.stringify(started.task).includes("不要带上的正文"), false);
    } finally {
      agent.close();
    }
  });

  it("steers a follow-up into the running turn while another executor stays offline", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("B 在跑", "steer-live");
      const liveId = kernel.starts[0].returned.run_id;
      await agent.switchExecutor("inst-a");
      const available = kernel.listExecutors.bind(kernel);
      kernel.listExecutors = async () => (await available()).filter((item) => item.id !== "inst-a");
      await agent.acceptMessage("给 A", "steer-a");
      await agent.poll();
      kernel.complete(liveId, "收到");
      await agent.poll();
      await agent.postMessage("B 开始", "steer-b");
      assert.equal(kernel.starts.at(-1).executorId, "inst-b");
      await agent.postMessage("B 追加", "steer-more");
      assert.equal(kernel.inputs.some((item) => item.text === "B 追加" && item.runId === kernel.starts.at(-1).returned.run_id), true);
      const offline = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "steer-a");
      assert.equal(offline.turn_state, "pending");
      assert.equal(offline.waiting_reason, "executor_offline");
      assert.match(offline.note, /原来的执行器暂时不在/);
      assert.equal(agentPageHtml().includes('actions.indexOf("retarget")'), true);
    } finally {
      agent.close();
    }
  });

  it("exposes truthful front-turn activity and waiting states", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("帮我看看", "activity-1");
      const user = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "activity-1");
      const runId = kernel.starts[0].returned.run_id;
      assert.deepEqual(agent.snapshot().activities, [{ bubble_id: user.id, state: "pending" }]);
      kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working", text: "不应显示的内部内容" } });
      await agent.poll();
      assert.deepEqual(agent.snapshot().activities, [{ bubble_id: user.id, state: "working" }]);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("不应显示的内部内容")), false);
      kernel.setQuestions(runId, [{ question_id: "q-activity", prompt: "选哪一个？", options: ["一个"] }]);
      await agent.poll();
      assert.deepEqual(agent.snapshot().activities, [{ bubble_id: user.id, state: "waiting" }]);
      kernel.complete(runId, "完成了");
      await agent.poll();
      assert.deepEqual(agent.snapshot().activities, []);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "完成了"), true);
    } finally {
      agent.close();
    }
  });

  it("keeps observed executor activity across restarts without exposing transcript text", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("处理一下", "activity-restart");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { turn: { state: "open" }, text: "内部内容" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "working");
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().activities[0].state, "working");
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("内部内容")), false);
    assert.equal(kernel.starts.length, 1);
    assert.equal(kernel.itemReads.some((read) => read.runId === runId && read.after === 1), true);
    restarted.close();
  });

  it("never resubmits a timed-out turn to the newly selected conversation or Agent", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b", "c-alpha");
      await agent.postMessage("合合日报", "stall-once");
      const id = kernel.starts[0].returned.run_id;
      await agent.switchExecutor("inst-a", "c-beta");
      const summary = "工具 search_conversations 超过 5 分钟没有完成。尚未确认执行器已停止。";
      Object.assign(kernel.runs.get(id), { status: "failed", summary, result_kind: "error", result_reason: summary });
      kernel.pushItem(id, { seq: 1, kind: "result", body: { summary } });
      await agent.poll();
      await new Promise((resolve) => setTimeout(resolve, 30));
      await agent.poll();
      const state = agent.snapshot();
      assert.equal(kernel.starts.length, 1);
      assert.equal(state.active_conversation, "c-beta");
      const notice = state.bubbles.find((bubble) => bubble.id === `b-${id}-close`);
      assert.equal(notice.conversation_id, "c-alpha");
      assert.match(notice.body, /尚未确认/);
      assert.equal(state.bubbles.some((bubble) => bubble.note?.includes("正在重试")), false);
    } finally { agent.close(); }
  });

  it("recovers a journaled message on its original Agent without switching the active chat", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.switchExecutor("inst-b", "c-alpha");
      await agent.switchExecutor("inst-a", "c-beta");
      rememberOutgoing(dataDir, [{ text: "甲", clientId: "journal-a", conversationId: "c-alpha", executorId: "inst-b" }]);
      await agent.poll();
      assert.equal(kernel.starts[0].executorId, "inst-b");
      assert.equal(agent.snapshot().active_conversation, "c-beta");
      assert.equal(agent.snapshot().bubbles.find((b) => b.client_id === "journal-a").conversation_id, "c-alpha");
      await agent.acceptMessages([{ clientId: "journal-a", text: "甲" }], "c-alpha", "inst-b");
      await agent.poll();
      assert.equal(agent.snapshot().active_conversation, "c-beta");
      assert.equal(kernel.starts.length, 1);
    } finally { agent.close(); }
  });

  browserIt("rolls back a rejected Agent switch and keeps a rejected card actionable", async () => {
    const state = {
      executor_id: "a", active_conversation: "c-alpha",
      executors: ["a", "b"].map((id) => ({ id, label: id, interactive: true })),
      bubbles: [
        { id: "u", role: "user", kind: "text", body: "检查进度", target_executor_id: "a", turn_state: "done" },
        { id: "q", role: "agent", kind: "card", body: "继续", turn_state: "done" },
      ],
      sessions: [{ bubble_id: "u", thread_id: "dsh:original", status: "failed", executor_id: "a" }],
      activities: [], tasks: [], cards: [{ id: "card", type: "continue", status: "open", bubble_id: "q", payload: {} }],
      memory: { about: "", rules: "", log: "" },
    };
    const requests = [];
    const server = require("node:http").createServer((req, res) => {
      if (req.method === "POST") {
        requests.push(req.url);
        res.writeHead(409);
        res.end(JSON.stringify({ error: { message: "请求冲突" } }));
      } else if (req.url === "/api/state") res.end(JSON.stringify(state));
      else {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      const result = await chrome.evaluate(`(async () => {
        const get = (s) => document.querySelector(s);
        async function until(ok) {
          for (let i=0; i<100; i++) {
            if (ok()) return;
            await new Promise(r=>setTimeout(r,20));
          }
          throw Error("missing UI feedback");
        }
        await until(()=>get("#executor")?.value==="a");
        get("#executor").value="b";
        const switching=get("#executor").onchange();
        const locked=get("#send").disabled;
        await switching;
        const selected=get("#executor").value;
        const warning=get("#action-feedback").textContent;
        get("[data-act=continue]").click();
        await until(()=>get("#action-feedback").textContent.includes("提交未确认") && !get("[data-act=continue]").disabled);
        let thread;
        window.regenic = { openRecord: entry => { thread = entry.thread_id; } };
        get("[data-act=thread]").click();
        get("[data-act=restore-draft]").click();
        return JSON.stringify({locked,selected,warning,thread,draft:get("#draft").value});
      })()`);
      const page = JSON.parse(result);
      assert.equal(page.locked, true);
      assert.equal(page.thread, "dsh:original");
      assert.equal(page.draft, "检查进度");
      assert.equal(page.selected, "a");
      assert.match(page.warning, /请求冲突/);
      assert.deepEqual(requests, ["/api/executor", "/api/cards/card/continue"]);
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("shows a finished turn without treating its text as the answer", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看一轮", "turn-end");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working", text: "进度不是回答" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "working");
    kernel.pushItem(runId, { seq: 2, kind: "transcript", body: { turn: { state: "ended" }, text: "结束也不是回答" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "ended");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("进度不是回答")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("结束也不是回答")), false);
    assert.equal(agent.snapshot().cards.some((card) => card.payload.output === "unresolved"), false);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().activities[0].state, "ended");
    assert.equal(kernel.starts.length, 1);
    restarted.close();
  });

  it("shows a failed turn as unfinished and keeps its text out of the chat", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看失败", "turn-fail");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working", text: "进度不是回答" } });
    kernel.pushItem(runId, { seq: 2, kind: "source", body: { thread_id: "sess-fail", output: "unresolved" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "working");
    kernel.pushItem(runId, {
      seq: 3,
      kind: "transcript",
      body: { turn: { state: "ended", ok: false, reason: "error" }, text: "失败文本不是回答" },
    });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "failed");
    const notice = agent.snapshot().bubbles.find((bubble) => bubble.body.includes("这一轮没有完成"));
    assert.match(notice.body, /结果尚未确认/);
    assert.match(notice.body, /原会话是 sess-fail/);
    assert.match(notice.body, /不会重新执行/);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("失败文本不是回答")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("进度不是回答")), false);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().activities[0].state, "failed");
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("这一轮没有完成")).length, 1);
    assert.equal(kernel.starts.length, 1);
    restarted.close();
  });

  it("shows a verified failure reason once and lets the next message start", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看失败原因", "turn-fail-reason");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-reason", output: "unresolved" } });
    await agent.poll();
    kernel.runs.get(runId).status = "failed";
    kernel.runs.get(runId).summary = "这一轮失败：failed";
    await agent.poll();
    const notice = agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${runId}-close`);
    assert.match(notice.body, /这一轮失败：failed/);
    assert.match(notice.body, /原会话是 sess-reason/);
    assert.match(notice.body, /不会重新执行/);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("SAY")), false);
    await agent.postMessage("下一件", "after-fail");
    await agent.poll();
    assert.equal(kernel.starts.length, 2);
    assert.match(kernel.starts[1].task, /下一件/);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === `b-${runId}-close`).length, 1);
    assert.equal(kernel.starts.length, 2);
    restarted.close();
  });

  it("keeps quiet empty and a normal answer with the same words apart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看静默", "quiet-kind");
    const quietId = kernel.starts[0].returned.run_id;
    kernel.runs.get(quietId).status = "completed";
    kernel.runs.get(quietId).summary = "QUIET";
    kernel.runs.get(quietId).result_kind = "quiet";
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "QUIET"), false);
    await agent.postMessage("看空结果", "empty-kind");
    const emptyId = kernel.starts[1].returned.run_id;
    kernel.runs.get(emptyId).status = "completed";
    kernel.runs.get(emptyId).summary = "这一轮没有新的回答";
    kernel.runs.get(emptyId).result_kind = "empty";
    await agent.poll();
    assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${emptyId}-close`).body, /这一轮没有新的回答/);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${emptyId}-0`), false);
    await agent.postMessage("看正文", "same-words");
    const messageId = kernel.starts[2].returned.run_id;
    kernel.runs.get(messageId).status = "completed";
    kernel.runs.get(messageId).summary = "这一轮没有新的回答";
    kernel.runs.get(messageId).result_kind = "message";
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${messageId}-0`).body, "这一轮没有新的回答");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${messageId}-close`), false);
    await agent.switchExecutor("inst-b");
    await agent.postMessage("看截断", "cut");
    const cutId = kernel.starts[kernel.starts.length - 1].returned.run_id;
    kernel.runs.get(cutId).status = "completed";
    kernel.runs.get(cutId).summary = "SAY\n半句\nTASK 别执行\n不要做";
    kernel.runs.get(cutId).result_kind = "truncated";
    kernel.runs.get(cutId).result_reason = "max-tokens";
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("半句")), true);
    assert.equal(agent.snapshot().tasks.some((task) => task.title?.includes("别执行") || task.status_line?.includes("别执行")), false);
    const started = kernel.starts.length;
    const card = agent.snapshot().cards.find((item) => item.id === `card-${cutId}-continue`);
    assert.equal(card.type, "continue");
    assert.equal(agent.snapshot().cards.some((item) => item.id === `card-${cutId}-empty`), false);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === `b-${emptyId}-close`).length, 1);
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.id === `b-${emptyId}-empty`), false);
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.id === `b-${emptyId}-0`), false);
    assert.equal(restarted.snapshot().tasks.some((task) => task.title?.includes("别执行") || task.status_line?.includes("别执行")), false);
    assert.equal(kernel.starts.length, started);
    const again = restarted.snapshot().cards.find((item) => item.id === `card-${cutId}-continue`);
    assert.equal(again.status, "open");
    const cutRun = kernel.runs.get(cutId);
    await restarted.continueTruncated(again.id);
    await restarted.continueTruncated(again.id);
    assert.equal(kernel.starts.length, started + 1);
    assert.equal(kernel.starts[started].chainId, cutRun.chain_id);
    assert.equal(kernel.starts[started].executorId, cutRun.executor_id);
    assert.equal(kernel.starts[started].continue, true);
    assert.match(kernel.starts[started].task, /继续刚才被截断的回答/);
    restarted.close();
  });

  it("records a scheduled failure and reminds only when it happens again", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看定时失败", "fail-dest");
    const runId = kernel.starts[0].returned.run_id;
    kernel.runs.get(runId).status = "completed";
    kernel.runs.get(runId).summary = "收到";
    kernel.runs.get(runId).result_kind = "message";
    await agent.poll();
    const destination = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "fail-dest").id;
    kernel.pushDelivery({
      key: "daily/item-1/run-fail-1",
      schedule_id: "daily",
      run_id: "run-fail-1",
      destination_id: destination,
      request_id: destination,
      app_id: "regenic.agent",
      body: "failed",
      disposition: "failed",
      result_kind: "error",
    });
    await agent.poll();
    const noted = agent.snapshot().bubbles.find((bubble) => bubble.id === destination);
    assert.match(noted.note, /定时任务 失败：failed/);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("定时任务 失败：failed")).length, 1);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("连续失败")), false);
    assert.equal(kernel.starts.length, 1);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.match(restarted.snapshot().bubbles.find((bubble) => bubble.id === destination).note, /定时任务 失败：failed/);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("定时任务 失败")).length, 1);
    kernel.pushDelivery({
      key: "daily/item-1/run-fail-1",
      schedule_id: "daily",
      run_id: "run-fail-1",
      destination_id: destination,
      request_id: destination,
      app_id: "regenic.agent",
      body: "failed",
      disposition: "failed",
      result_kind: "error",
    });
    kernel.pushDelivery({
      key: "daily/item-1/run-fail-2",
      schedule_id: "daily",
      run_id: "run-fail-2",
      destination_id: destination,
      request_id: destination,
      app_id: "regenic.agent",
      body: "failed",
      disposition: "failed",
      result_kind: "error",
    });
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("连续失败")).length, 1);
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("连续失败")).length, 1);
    assert.equal(kernel.starts.length, 1);
    restarted.close();
  });

  it("does not execute a truncated background answer and keeps one continue card", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("汇总一下", "cut-task");
    kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "汇总发票", "instruction": "读报销"});
    await agent.poll();
    kernel.complete(kernel.starts[0].returned.run_id, "我去汇总");
    await agent.poll();
    const taskRun = kernel.starts[1].returned.run_id;
    kernel.runs.get(taskRun).status = "completed";
    kernel.runs.get(taskRun).summary = "SAY\n半句\nREMEMBER rule\n不该保存";
    kernel.runs.get(taskRun).result_kind = "truncated";
    kernel.runs.get(taskRun).result_reason = "max-tokens";
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("半句") && bubble.body.includes("回答已截断")), true);
    assert.equal(agent.snapshot().tasks.some((task) => (task.status_line ?? "").includes("半句") && (task.status_line ?? "").includes("回答已截断")), true);
    const rules = existsSync(join(dataDir, "rules.md")) ? readFileSync(join(dataDir, "rules.md"), "utf8") : "";
    assert.equal(rules.includes("不该保存"), false);
    const starts = kernel.starts.length;
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("半句") && bubble.body.includes("回答已截断")), true);
    assert.equal((existsSync(join(dataDir, "rules.md")) ? readFileSync(join(dataDir, "rules.md"), "utf8") : "").includes("不该保存"), false);
    assert.equal(kernel.starts.length, starts);
    restarted.close();

    const empty = await openAgent();
    await empty.agent.switchExecutor("inst-b");
    await empty.agent.postMessage("看空截断", "cut-empty");
    const cutId = empty.kernel.starts[empty.kernel.starts.length - 1].returned.run_id;
    empty.kernel.runs.get(cutId).status = "completed";
    empty.kernel.runs.get(cutId).summary = "";
    empty.kernel.runs.get(cutId).result_kind = "truncated";
    await empty.agent.poll();
    assert.equal(empty.agent.snapshot().cards.filter((card) => card.id === `card-${cutId}-continue`).length, 1);
    assert.equal(empty.agent.snapshot().cards.some((card) => card.id === `card-${cutId}-empty`), false);
    empty.agent.close();
    const again = new PersonalAgent({ dataDir: empty.dataDir, kernel: empty.kernel });
    await again.start();
    assert.equal(again.snapshot().cards.filter((card) => card.id === `card-${cutId}-continue`).length, 1);
    assert.equal(again.snapshot().cards.some((card) => card.id === `card-${cutId}-empty`), false);
    again.close();
  });

  it("continues the original truncated turn once", async () => {
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const priorDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const priorKernel = new FakeKernel();
    const prior = new PersonalAgent({ dataDir: priorDir, kernel: priorKernel, now: () => clock });
    await prior.start();
    await prior.switchExecutor("inst-b");
    await prior.postMessage("先说一句", "cut-prior");
    priorKernel.complete(priorKernel.starts[priorKernel.starts.length - 1].returned.run_id, "收到");
    await prior.poll();
    await prior.postMessage("看截断", "cut-second");
    const priorCut = priorKernel.starts[priorKernel.starts.length - 1].returned.run_id;
    const priorRun = priorKernel.runs.get(priorCut);
    priorKernel.runs.get(priorCut).status = "completed";
    priorKernel.runs.get(priorCut).summary = "半句";
    priorKernel.runs.get(priorCut).result_kind = "truncated";
    await prior.poll();
    const priorCard = prior.snapshot().cards.find((item) => item.id === `card-${priorCut}-continue`);
    const priorBefore = priorKernel.starts.length;
    await prior.continueTruncated(priorCard.id);
    assert.equal(priorKernel.starts.length, priorBefore + 1);
    assert.equal(priorKernel.starts[priorBefore].chainId, priorRun.chain_id);
    assert.equal(priorKernel.starts[priorBefore].executorId, "inst-b");
    assert.equal(priorKernel.starts[priorBefore].continue, true);
    prior.close();

    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const agent = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("看截断", "cut-bind");
    const cutId = kernel.starts[kernel.starts.length - 1].returned.run_id;
    const cutRun = kernel.runs.get(cutId);
    kernel.runs.get(cutId).status = "completed";
    kernel.runs.get(cutId).summary = "半句";
    kernel.runs.get(cutId).result_kind = "truncated";
    await agent.poll();
    await agent.postMessage("另一句", "later-turn");
    kernel.complete(kernel.starts[kernel.starts.length - 1].returned.run_id, "收到");
    await agent.poll();
    const card = agent.snapshot().cards.find((item) => item.id === `card-${cutId}-continue`);
    const before = kernel.starts.length;
    await agent.continueTruncated(card.id);
    assert.equal(kernel.starts.length, before);
    assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "open");
    assert.match(agent.snapshot().cards.find((item) => item.id === card.id).payload.notice, /手动继续/);
    agent.close();

    const nextDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const nextKernel = new FakeKernel();
    clock = new Date("2026-12-16T07:00:00.000Z");
    const next = new PersonalAgent({ dataDir: nextDir, kernel: nextKernel, now: () => clock });
    await next.start();
    await next.switchExecutor("inst-b");
    await next.postMessage("看截断", "cut-day");
    const dayId = nextKernel.starts[nextKernel.starts.length - 1].returned.run_id;
    const dayRun = nextKernel.runs.get(dayId);
    nextKernel.runs.get(dayId).status = "completed";
    nextKernel.runs.get(dayId).summary = "半句";
    nextKernel.runs.get(dayId).result_kind = "truncated";
    await next.poll();
    clock = new Date("2026-12-17T07:00:00.000Z");
    await next.postMessage("第二天", "next-day");
    nextKernel.complete(nextKernel.starts[nextKernel.starts.length - 1].returned.run_id, "收到");
    await next.poll();
    await next.switchExecutor("inst-a");
    const dayCard = next.snapshot().cards.find((item) => item.id === `card-${dayId}-continue`);
    nextKernel.failNextStart = true;
    const dayBefore = nextKernel.starts.length;
    await next.continueTruncated(dayCard.id);
    assert.equal(next.snapshot().cards.find((item) => item.id === dayCard.id).status, "done");
    await next.poll();
    assert.equal(nextKernel.starts.length, dayBefore + 1);
    assert.equal(nextKernel.starts[dayBefore].chainId, dayRun.chain_id);
    assert.equal(nextKernel.starts[dayBefore].executorId, "inst-b");
    assert.equal(nextKernel.starts[dayBefore].continue, true);
    await next.continueTruncated(dayCard.id);
    assert.equal(nextKernel.starts.length, dayBefore + 1);
    next.close();
  });

  it("keeps a queued continue off the next day's running turn", async () => {
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const agent = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("看截断", "cut-steer");
    const cutId = kernel.starts[kernel.starts.length - 1].returned.run_id;
    const cutRun = kernel.runs.get(cutId);
    kernel.runs.get(cutId).status = "completed";
    kernel.runs.get(cutId).summary = "半句";
    kernel.runs.get(cutId).result_kind = "truncated";
    await agent.poll();
    clock = new Date("2026-12-17T07:00:00.000Z");
    await agent.postMessage("第二天", "next-day-live");
    const liveId = kernel.starts[kernel.starts.length - 1].returned.run_id;
    assert.equal(kernel.runs.get(liveId).status, "running");
    const card = agent.snapshot().cards.find((item) => item.id === `card-${cutId}-continue`);
    await agent.continueTruncated(card.id);
    await agent.continueTruncated(card.id);
    assert.equal(kernel.inputs.some((item) => String(item.text).includes("继续刚才被截断的回答")), false);
    assert.equal(kernel.inputs.some((item) => item.runId === liveId && String(item.text).includes("继续刚才被截断的回答")), false);
    const continuedNow = kernel.starts.filter((item) => item.continue === true && item.chainId === cutRun.chain_id);
    assert.equal(continuedNow.length, 1);
    assert.equal(continuedNow[0].executorId, "inst-b");
    agent.close();

    const restarted = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await restarted.start();
    assert.equal(kernel.inputs.some((item) => String(item.text).includes("继续刚才被截断的回答")), false);
    kernel.complete(liveId, "收到");
    await restarted.poll();
    assert.equal(kernel.starts.filter((item) => item.continue === true && item.chainId === cutRun.chain_id).length, 1);
    restarted.close();
  });

  it("retries a continue that never started after the executor returns", async () => {
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const agent = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("看截断", "cut-retry");
    const cutId = kernel.starts[kernel.starts.length - 1].returned.run_id;
    const cutRun = kernel.runs.get(cutId);
    kernel.runs.get(cutId).status = "completed";
    kernel.runs.get(cutId).summary = "半句";
    kernel.runs.get(cutId).result_kind = "truncated";
    await agent.poll();
    clock = new Date("2026-12-17T07:00:00.000Z");
    await agent.postMessage("第二天", "next-day-retry");
    const liveId = kernel.starts[kernel.starts.length - 1].returned.run_id;
    const card = agent.snapshot().cards.find((item) => item.id === `card-${cutId}-continue`);
    const available = kernel.listExecutors.bind(kernel);
    kernel.listExecutors = async () => (await available()).filter((item) => item.id !== "inst-b");
    await agent.continueTruncated(card.id);
    const reopened = agent.snapshot().cards.find((item) => item.id === card.id);
    assert.equal(reopened.status, "open");
    assert.match(reopened.payload.notice, /手动继续/);
    assert.equal(kernel.starts.some((item) => item.continue === true && item.chainId === cutRun.chain_id), false);
    kernel.complete(liveId, "收到");
    kernel.listExecutors = available;
    await agent.poll();
    const before = kernel.starts.length;
    await agent.continueTruncated(card.id);
    await agent.continueTruncated(card.id);
    assert.equal(kernel.starts.length, before + 1);
    assert.equal(kernel.starts[before].chainId, cutRun.chain_id);
    assert.equal(kernel.starts[before].executorId, "inst-b");
    assert.equal(kernel.starts[before].continue, true);
    assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    agent.close();
  });

  it("reopens continue after a definite start rejection and retries once", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("看截断", "cut-reject");
    const cutId = kernel.starts[kernel.starts.length - 1].returned.run_id;
    const cutRun = kernel.runs.get(cutId);
    kernel.runs.get(cutId).status = "completed";
    kernel.runs.get(cutId).summary = "半句";
    kernel.runs.get(cutId).result_kind = "truncated";
    await agent.poll();
    const card = agent.snapshot().cards.find((item) => item.id === `card-${cutId}-continue`);
    kernel.rejectNextStart = new KernelRequestError(409, "executor_unavailable", "原来的执行器暂时不能续上这一轮。");
    const before = kernel.starts.length;
    await agent.continueTruncated(card.id);
    assert.equal(kernel.starts.length, before);
    assert.equal(kernel.starts.some((item) => item.continue === true && item.chainId === cutRun.chain_id), false);
    const reopened = agent.snapshot().cards.find((item) => item.id === card.id);
    assert.equal(reopened.status, "open");
    assert.match(reopened.payload.notice, /暂时不能续上/);
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === `continue-${card.id}`).turn_state, "done");
    await agent.poll();
    assert.equal(kernel.starts.length, before);
    agent.close();

    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().cards.find((item) => item.id === card.id).status, "open");
    await restarted.continueTruncated(card.id);
    await restarted.continueTruncated(card.id);
    assert.equal(kernel.starts.length, before + 1);
    assert.equal(kernel.starts[before].chainId, cutRun.chain_id);
    assert.equal(kernel.starts[before].executorId, "inst-b");
    assert.equal(kernel.starts[before].continue, true);
    assert.equal(restarted.snapshot().cards.find((item) => item.id === card.id).status, "done");
    restarted.close();
  });

  it("keeps reconciling an unknown continue after a later message", async () => {
    for (const fault of ["lost", "uncertain"]) {
      const { agent, kernel, dataDir } = await openAgent();
      await agent.switchExecutor("inst-b");
      await agent.postMessage("看截断", `cut-${fault}`);
      const cutId = kernel.starts[kernel.starts.length - 1].returned.run_id;
      const cutRun = kernel.runs.get(cutId);
      kernel.runs.get(cutId).status = "completed";
      kernel.runs.get(cutId).summary = "半句";
      kernel.runs.get(cutId).result_kind = "truncated";
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.id === `card-${cutId}-continue`);
      if (fault === "lost") kernel.loseNextStart = true;
      else kernel.rejectNextStart = new KernelRequestError(409, "execution_start_uncertain", "启动结果还不能确认");
      const before = kernel.starts.length;
      await agent.continueTruncated(card.id);
      const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === `continue-${card.id}`);
      assert.equal(waiting.turn_state, "reconciling");
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      await agent.postMessage("下一句", `after-${fault}`);
      const continued = kernel.starts.filter((item) => item.continue === true && item.chainId === cutRun.chain_id);
      assert.equal(continued.length, 1);
      assert.equal(continued[0].clientRequestId, `continue-${card.id}`);
      const linked = agent.snapshot().bubbles.find((bubble) => bubble.client_id === `continue-${card.id}`);
      assert.equal(linked.turn_state, "running");
      assert.equal(agent.snapshot().activities.some((item) => item.bubble_id === linked.id), true);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      agent.close();

      const restarted = new PersonalAgent({ dataDir, kernel });
      await restarted.start();
      const restored = restarted.snapshot().bubbles.find((bubble) => bubble.client_id === `continue-${card.id}`);
      assert.equal(kernel.starts.filter((item) => item.continue === true && item.chainId === cutRun.chain_id).length, 1);
      assert.equal(restarted.snapshot().cards.find((item) => item.id === card.id).status, "done");
      assert.equal(restored.turn_state, "running");
      assert.equal(restarted.snapshot().activities.some((item) => item.bubble_id === restored.id), true);
      restarted.close();
      assert.equal(kernel.starts.length >= before + 1, true);
    }
  });

  it("keeps an unknown continue when reconcile sees the executor offline", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("看截断", "cut-offline");
    const cutId = kernel.starts[kernel.starts.length - 1].returned.run_id;
    const cutRun = kernel.runs.get(cutId);
    kernel.runs.get(cutId).status = "completed";
    kernel.runs.get(cutId).summary = "半句";
    kernel.runs.get(cutId).result_kind = "truncated";
    await agent.poll();
    const card = agent.snapshot().cards.find((item) => item.id === `card-${cutId}-continue`);
    kernel.loseNextStart = true;
    await agent.continueTruncated(card.id);
    const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === `continue-${card.id}`);
    assert.equal(waiting.turn_state, "reconciling");
    kernel.rejectNextStart = new KernelRequestError(409, "executor_unavailable", "原来的执行器暂时不能续上这一轮。");
    await agent.poll();
    assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === `continue-${card.id}`).turn_state, "reconciling");
    await agent.poll();
    const continued = kernel.starts.filter((item) => item.continue === true && item.chainId === cutRun.chain_id);
    assert.equal(continued.length, 1);
    assert.equal(continued[0].clientRequestId, `continue-${card.id}`);
    assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    agent.close();
  });

  it("shows one close notice for a confirmed empty result", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看空结果", "empty-confirmed");
    const runId = kernel.starts[0].returned.run_id;
    kernel.runs.get(runId).status = "completed";
    kernel.runs.get(runId).summary = "";
    kernel.runs.get(runId).result_kind = "empty";
    await agent.poll();
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === `b-${runId}-close`).length, 1);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${runId}-empty`), false);
    assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${runId}-close`).body, /这一轮没有新的回答/);
    agent.close();

    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.prepare(`INSERT INTO bubbles (
      id, role, kind, body, client_id, task_id, turn_state, note, client_request_id, steer_run_id, start_request, seq, created_at
    ) VALUES (?, 'system', 'card', '没有收到可显示的结果', NULL, NULL, 'done', NULL, NULL, NULL, NULL, NULL, ?)`).run(
      `b-${runId}-empty`,
      "2026-12-16T07:00:00.000Z",
    );
    db.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === `b-${runId}-close`).length, 1);
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.id === `b-${runId}-empty`), false);
    restarted.close();

    const late = await openAgent();
    await late.agent.postMessage("等补回", "empty-late");
    const lateId = late.kernel.starts[0].returned.run_id;
    late.kernel.complete(lateId, "");
    await late.agent.poll();
    assert.equal(late.agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("没有收到可显示的结果")).length, 1);
    late.kernel.pushItem(lateId, { seq: 1, kind: "result", body: { summary: "补回的回答", source: { thread_id: "sess-late-empty" } } });
    await late.agent.poll();
    assert.equal(late.agent.snapshot().bubbles.filter((bubble) => bubble.body === "补回的回答").length, 1);
    assert.equal(late.agent.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    late.agent.close();

    const confirmed = await openAgent();
    await confirmed.agent.postMessage("看空结果", "empty-then-answer");
    const emptyId = confirmed.kernel.starts[0].returned.run_id;
    confirmed.kernel.runs.get(emptyId).status = "completed";
    confirmed.kernel.runs.get(emptyId).summary = "";
    confirmed.kernel.runs.get(emptyId).result_kind = "empty";
    await confirmed.agent.poll();
    assert.equal(confirmed.agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${emptyId}-close`), true);
    confirmed.kernel.pushItem(emptyId, {
      seq: 1,
      kind: "result",
      body: { summary: "补回的回答", source: { thread_id: "sess-empty-late" } },
    });
    await confirmed.agent.poll();
    assert.equal(confirmed.agent.snapshot().bubbles.filter((bubble) => bubble.body === "补回的回答").length, 1);
    assert.equal(confirmed.agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${emptyId}-close`), false);
    assert.equal(confirmed.agent.snapshot().bubbles.some((bubble) => (bubble.body ?? "").includes("这一轮没有新的回答")), false);
    confirmed.agent.close();
    const again = new PersonalAgent({ dataDir: confirmed.dataDir, kernel: confirmed.kernel });
    await again.start();
    assert.equal(again.snapshot().bubbles.filter((bubble) => bubble.body === "补回的回答").length, 1);
    assert.equal(again.snapshot().bubbles.some((bubble) => bubble.id === `b-${emptyId}-close`), false);
    again.close();
  });

  it("resets a failure streak after a later success", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("看连续失败", "streak-dest");
    const runId = kernel.starts[0].returned.run_id;
    kernel.runs.get(runId).status = "completed";
    kernel.runs.get(runId).summary = "收到";
    kernel.runs.get(runId).result_kind = "message";
    await agent.poll();
    const destination = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "streak-dest").id;
    const fact = (seq, key, run, disposition, body) => ({
      seq, key, schedule_id: "daily", run_id: run, destination_id: destination, request_id: destination,
      app_id: "regenic.agent", body, disposition,
    });
    kernel.pushDelivery(fact(1, "daily/fail-1", "run-fail-1", "failed", "failed"));
    kernel.pushDelivery(fact(2, "daily/ok", "run-ok", "notify", "今日结论"));
    kernel.pushDelivery(fact(3, "daily/fail-2", "run-fail-2", "failed", "failed"));
    kernel.deliveryLog.reverse();
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("连续失败：")), false);
    kernel.pushDelivery(fact(4, "daily/fail-3", "run-fail-3", "failed", "failed"));
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("连续失败：")).length, 1);
    kernel.deliveryLog.reverse();
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("连续失败：")).length, 1);
    kernel.pushDelivery(fact(5, "daily/quiet", "run-quiet", "quiet", "QUIET"));
    kernel.pushDelivery(fact(6, "daily/fail-4", "run-fail-4", "failed", "failed"));
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("连续失败：")).length, 1);
    assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === destination).note, /定时任务 失败：failed/);
    agent.close();
  });

  it("reads an executor failure claim without starting another run", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("看声称", "claim-fail");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-claim", output: "unresolved", claimed_status: "failed" },
    });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "failed");
    const notice = agent.snapshot().bubbles.find((bubble) => bubble.body.includes("这一轮没有完成"));
    assert.match(notice.body, /结果尚未确认/);
    assert.match(notice.body, /原会话是 sess-claim/);
    assert.match(notice.body, /不会重新执行/);
    assert.equal(kernel.starts.length, 1);
    kernel.pushItem(runId, { seq: 2, kind: "transcript", body: { activity: "working" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "working");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("这一轮没有完成")), false);
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("does not turn an executor completion claim into an answer", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("看完成声称", "claim-done");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-done", output: "unresolved", claimed_status: "completed" },
    });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "unresolved");
    const notice = agent.snapshot().bubbles.find((bubble) => bubble.body.includes("结果尚未确认"));
    assert.equal(notice.body.includes("没有完成"), false);
    assert.match(notice.body, /原会话是 sess-done/);
    assert.match(notice.body, /不会重新执行/);
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("rechecks a caught-up run whose completion claim was stored while it still looked busy", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.postMessage("做完了吗", "claim-stale");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working" } });
      kernel.pushItem(runId, {
        seq: 2,
        kind: "source",
        body: { thread_id: "sess-stale", output: "unresolved", claimed_status: "completed" },
      });
      await agent.poll();
      assert.equal(agent.snapshot().activities[0].state, "unresolved");
      agent.close();
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(join(dataDir, "agent.db"));
      db.prepare("UPDATE runs SET activity_state = 'working' WHERE run_id = ?").run(runId);
      db.prepare("DELETE FROM cards WHERE id = ?").run(`card-${runId}-unresolved`);
      db.prepare("DELETE FROM bubbles WHERE id = ?").run(`b-${runId}-unresolved`);
      db.close();
      const restarted = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z"), timeZone: "Asia/Shanghai" });
      await restarted.start();
      try {
        await restarted.poll();
        assert.equal(restarted.snapshot().activities[0].state, "unresolved");
        assert.equal(restarted.snapshot().cards.some((card) => card.type === "unresolved" && card.status === "open"), true);
        assert.equal(kernel.starts.length, 1);
      } finally {
        restarted.close();
      }
    } catch (error) {
      agent.close();
      throw error;
    }
  });

  it("lets a later completion claim end an earlier working transcript", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("做完了吗", "claim-after-work");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "working");
    kernel.pushItem(runId, {
      seq: 2,
      kind: "source",
      body: { thread_id: "sess-after-work", output: "unresolved", claimed_status: "completed" },
    });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "unresolved");
    assert.equal(agent.snapshot().cards.some((card) => card.type === "unresolved" && card.status === "open"), true);
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("waits for the first update before offering decisions on a newly bound source", async () => {
    let now = Date.parse("2026-12-16T07:00:00.000Z");
    const { agent, kernel } = await openAgent(() => new Date(now));
    await agent.postMessage("检查进度", "initial-source");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, {
      seq: 1, kind: "source", created_at: new Date(now).toISOString(),
      body: { thread_id: "dsh:source", request_id: "req", output: "unresolved" },
    });
    await agent.poll();
    const hasCard = () => agent.snapshot().cards.some(c => c.type === "unresolved");
    assert.equal(hasCard(), false);
    assert.equal(agent.snapshot().activities[0].state, "pending");
    now += 16000;
    await agent.poll();
    assert.equal(hasCard(), true);
    assert.equal(agent.snapshot().activities[0].state, "unresolved");
    agent.close();
  });

  it("shows a verified result once while the run stays open", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("等结果", "live-result");
    const runId = kernel.starts[0].returned.run_id;
    const user = () => agent.snapshot().bubbles.find((bubble) => bubble.client_id === "live-result");
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working", text: "进度不是回答" } });
    kernel.pushItem(runId, { seq: 2, kind: "source", body: { thread_id: "sess-live", output: "unresolved" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "working");
    kernel.pushItem(runId, { seq: 3, kind: "transcript", body: { turn: { state: "ended", ok: true } } });
    kernel.pushItem(runId, { seq: 4, kind: "result", body: { identity: "ambiguous", summary: "不能采用" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].state, "unresolved");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("不能采用")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("进度不是回答")), false);
    kernel.pushItem(runId, { seq: 5, kind: "result", body: { summary: "已经看到的回答" } });
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "已经看到的回答").length, 1);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("结果尚未确认")), false);
    assert.equal(agent.snapshot().activities[0].state, "ended");
    assert.equal(user().turn_state, "running");
    assert.equal(kernel.starts.length, 1);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "已经看到的回答").length, 1);
    agent.close();

    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "已经看到的回答").length, 1);
    assert.equal(kernel.starts.length, 1);
    kernel.complete(runId, "已经看到的回答");
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "已经看到的回答").length, 1);
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "live-result").turn_state, "done");
    assert.equal(kernel.starts.length, 1);
    restarted.close();
  });

  it("shows each later verified reply once and drops a duplicate", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("连续说", "many");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working", text: "进度不是回答" } });
    kernel.pushItem(runId, { seq: 2, kind: "result", body: { summary: "第一句" } });
    kernel.pushItem(runId, { seq: 3, kind: "result", body: { summary: "第二句" } });
    kernel.pushItem(runId, { seq: 4, kind: "result", body: { summary: "第一句" } });
    kernel.pushItem(runId, { seq: 5, kind: "result", body: { identity: "ambiguous", summary: "不能采用" } });
    kernel.pushItem(runId, { seq: 6, kind: "result", body: { summary: "第三句" } });
    await agent.poll();
    const bodies = agent.snapshot().bubbles.map((bubble) => bubble.body);
    assert.equal(bodies.filter((body) => body === "第一句").length, 1);
    assert.equal(bodies.filter((body) => body === "第二句").length, 1);
    assert.equal(bodies.filter((body) => body === "第三句").length, 1);
    assert.equal(bodies.indexOf("第一句") < bodies.indexOf("第二句"), true);
    assert.equal(bodies.indexOf("第二句") < bodies.indexOf("第三句"), true);
    assert.equal(bodies.some((body) => body.includes("进度不是回答")), false);
    assert.equal(bodies.some((body) => body.includes("不能采用")), false);
    assert.equal(kernel.starts.length, 1);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "第三句").length, 1);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "第一句").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "第二句").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "第三句").length, 1);
    assert.equal(kernel.starts.length, 1);
    restarted.close();
  });

  browserIt("renders activity next to the message and clears it when the reply arrives", async () => {
    const { createServer } = require("node:http");
    let state = {
      executor_id: "inst-a", executors: [{ id: "inst-a", label: "DSH", interactive: true }],
      bubbles: [{ id: "u1", role: "user", body: "你好", turn_state: "running", note: null }],
      activities: [{ bubble_id: "u1", state: "working" }], tasks: [], cards: [],
      memory: { about: "", rules: "", log: "" },
    };
    const server = createServer((req, res) => {
      if (req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state));
      } else {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      const waitFor = async (condition) => {
        for (let n = 0; n < 80; n += 1) {
          if (await chrome.evaluate(condition)) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.fail("activity did not update: " + condition);
      };
      await waitFor(`document.querySelector(".activity")?.textContent.includes("处理中")`);
      state.activities[0].state = "waiting";
      await waitFor(`document.querySelector(".activity")?.textContent.includes("等你回答")`);
      state.activities = [];
      state.bubbles[0].turn_state = "done";
      state.bubbles.push({ id: "a1", role: "agent", body: "完成了", turn_state: "done", note: null });
      await waitFor(`!document.querySelector(".activity") && document.querySelector("#chat").innerText.includes("完成了")`);
      // A source turn can remain live after the original run has settled.
      state.sessions = [{ run_id: "r1", thread_id: "s1", bubble_id: "u1" }];
      state.bubbles.push({ id: "q", role: "agent", kind: "card", body: "选哪个？" });
      state.cards = [{ id: "c1", run_id: "r1", bubble_id: "q", type: "question", status: "open",
        payload: { source: "run", items: [{ id: "one", prompt: "选哪个？", options: ["A", "B"] }] } }];
      await waitFor(`document.querySelector('[data-act="answer"]')?.disabled`);
      await chrome.evaluate(`document.querySelector('[value="B"]').click()`);
      await waitFor(`!document.querySelector('[data-act="answer"]').disabled`);
      state.cards[0].status = "done";
      state.cards[0].answered_at = new Date(Date.now() - 35000).toISOString();
      state.cards[0].payload.answer = [{ id: "one", selected: ["B"] }];
      state.bubbles.push({ id: "st", kind: "activity", body: "来源会话进行中", projection: {
        entry_kind: "status", association: "bound", turn_state: "open", source_thread_id: "s1",
        occurred_at: new Date(Date.now() - 30000).toISOString(),
      } });
      await waitFor(`document.querySelector(".activity.pending")?.textContent.includes("正在继续处理")`);
      state.bubbles.push({ id: "a2", role: "agent", kind: "text", body: "后续答复" });
      await waitFor(`!document.querySelector(".activity.pending") && document.querySelector("#chat").innerText.includes("后续答复")`);
      const at = n => new Date(1700000000000 + n * 1000).toISOString();
      state.sessions = [{ run_id: "r2", thread_id: "s2", bubble_id: "root", status: "completed" }];
      state.cards = [];
      const source = (n, reply) => ({ id: "src" + n, kind: "source", role: "system", body: reply,
        projection: { speaker: "assistant", requestless: true, association: "unbound", source_thread_id: "s2", occurred_at: at(n), reply } });
      state.bubbles = [
        { id: "root", role: "user", body: "第一问", created_at: at(0), turn_state: "done" },
        ...[1,3,4,6].map((n,i) => ({ id: "t"+n, role: "system", kind: "activity", body: "状态", created_at: at(0)+"/"+n,
          projection: { entry_kind: "status", source_thread_id: "s2", association: "bound", turn_state: i%2 ? "ended" : "open",
            turn_ok: true, occurred_at: at(n) } })),
        { id: "result", role: "agent", body: "最终回复", kind: "text", created_at: at(0)+"/result/1" },
        { id: "extra", role: "user", body: "追问", turn_state: "done", accepted_steer: "r2" },
        source(2, "[脚本](</local/package.json#L3>)"), source(5, "最终回复"),
      ];
      await waitFor(`document.querySelector(".earlier code")?.textContent === "脚本"`);
      assert.equal(await chrome.evaluate(`Array.from(document.querySelectorAll("[data-message]"), el => el.dataset.message).join()`), "root,extra,result");
      state.bubbles.at(-2).projection.requestless = false;
      await waitFor(`!document.querySelector(".earlier") && document.querySelector("#chat").innerText.includes("已追加")`);
      state.bubbles.at(-2).projection.requestless = true;
      state.bubbles.at(-1).projection.reply = "中间回复";
      state.bubbles.push(
        { id: "extra2", role: "user", body: "再补充", turn_state: "done", accepted_steer: "r2" },
        ...[7, 9].map((n, i) => ({ ...state.bubbles[i + 1], id: "t" + n,
          created_at: at(0) + "/" + n, projection: { ...state.bubbles[i + 1].projection, occurred_at: at(n) } })),
        source(8, "最终回复"),
      );
      await waitFor(`document.querySelector(".earlier")?.textContent.includes("中间回复")`);
      assert.equal(await chrome.evaluate(`Array.from(document.querySelectorAll("[data-message]"), el => el.dataset.message).join()`), "root,extra,extra2,result");
      assert.equal(await chrome.evaluate(`document.querySelector(".earlier").textContent.includes("最终回复")`), false);
      state.bubbles.at(-2).projection.turn_ok = false;
      await waitFor(`!document.querySelector(".earlier")`);
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  browserIt("keeps a late tool step with the turn and offers copy, edit and duration", async () => {
    const { createServer } = require("node:http");
    const start = "2026-12-26T10:46:01.945Z";
    const state = {
      executor_id: "inst-a", executors: [{ id: "inst-a", label: "DSH", interactive: true, client_tools: true }],
      sessions: [{ run_id: "r1", thread_id: "s1", bubble_id: "u1", status: "completed" }],
      activities: [], tasks: [], cards: [],
      memory: { about: "", rules: "", log: "" },
      bubbles: [
        { id: "u1", role: "user", kind: "text", body: "只测试 Worker", created_at: start + "#000001", turn_state: "done" },
        { id: "op1", role: "system", kind: "activity", body: "tool/call · Read", created_at: start + "#000001/2026-12-26T10:46:03.000Z/op1",
          projection: { association: "bound", entry_kind: "activity", source_thread_id: "s1", occurred_at: "2026-12-26T10:46:03.000Z" } },
        { id: "a1", role: "agent", kind: "text", body: "运行：\n```sh\npnpm test\n```", created_at: start + "#000001/result/1", turn_state: "done" },
        { id: "op2", role: "system", kind: "activity", body: "tool/call · Grep", created_at: start + "#000001/2026-12-26T10:46:20.000Z/op2",
          projection: { association: "bound", entry_kind: "activity", source_thread_id: "s1", occurred_at: "2026-12-26T10:46:20.000Z" } },
      ],
    };
    const server = createServer((req, res) => {
      if (req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state));
      } else {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      await waitForComposer(chrome);
      const waitFor = async (condition) => {
        for (let n = 0; n < 80; n += 1) {
          if (await chrome.evaluate(condition)) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.fail("chat did not settle: " + condition);
      };
      await waitFor(`document.querySelector(".activity-progress > summary .turn-time")?.textContent === "用时 18秒"`);
      assert.equal(await chrome.evaluate(`document.querySelectorAll(".activity-progress").length`), 1);
      assert.equal(await chrome.evaluate(`document.querySelector("#chat").innerText.indexOf("执行记录") < document.querySelector("#chat").innerText.indexOf("pnpm test")`), true);
      assert.equal(await chrome.evaluate(`document.querySelector('[data-message="u1"]')?.closest(".msg")?.querySelector('[data-act="edit-message"]') != null`), true);
      assert.equal(await chrome.evaluate(`document.querySelector('[data-act="copy-code"]')?.textContent`), "复制");
      assert.equal(await chrome.evaluate(`document.querySelector('[data-act="copy-table"]') == null`), true);
      await chrome.evaluate(`document.querySelector('[data-act="edit-message"]').click()`);
      await waitFor(`document.querySelector("#draft")?.value === "只测试 Worker"`);
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("limits waiting feedback to the run executor and chain", () => {
    const { ConversationLoop } = require("../dist/conversation-loop");
    const changes = [];
    const store = {
      blockedPending: () => [],
      run: () => ({ executor_id: "e", chain_id: "a" }),
      bubbles: () => [["e", "a"], ["e", "b"], ["f", "a"]].map(([executor, chain]) => ({
        id: executor + chain, role: "user", turn_state: "pending",
        target_executor_id: executor, target_chain_id: chain,
      })),
      updateBubble: (id) => changes.push(id),
    };
    new ConversationLoop({ store }).markWaiting("r", "unconfirmed");
    assert.deepEqual(changes, ["ea"]);
  });

  browserIt("keeps executor, queue and title in place when archive gains focus", async () => {
    const { createServer } = require("node:http");
    const title = "同名的长对话".repeat(8);
    const label = "测试执行器".repeat(8);
    const state = {
      active_conversation: "a", executor_id: "one",
      conversations: [
        { id: "a", title, executor_id: "one" },
        { id: "b", title, executor_id: "two", running: true },
      ],
      executors: [{ id: "one", label: "One" }, { id: "two", label }],
      bubbles: [{ id: "q", conversation_id: "b", role: "user", kind: "text", body: "下一条", turn_state: "pending" }],
      activities: [], sessions: [], tasks: [], cards: [], memory: { about: "", rules: "", log: "" },
    };
    const server = createServer((req, res) => {
      if (req.url === "/api/state") return res.end(JSON.stringify(state));
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(agentPageHtml());
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      await waitForComposer(chrome);
      const rows = await chrome.evaluate(`[...document.querySelectorAll("#threads .side-item")].map(row => {
        const button = row.querySelector('[data-nav="chat"]');
        const archive = row.querySelector(".item-action");
        const executor = button.querySelector(".item-executor");
        const boxes = () => [...button.children].map(el => {
          const { left, right } = el.getBoundingClientRect();
          return [left, right];
        });
        const before = boxes();
        archive.focus();
        const after = boxes();
        return {
          label: executor.title, queue: button.querySelector(".queue-count")?.textContent || "",
          stable: JSON.stringify(before) === JSON.stringify(after),
          visible: document.activeElement === archive && getComputedStyle(archive).opacity === "1"
            && after.every(([left, right]) => left < right && right <= archive.getBoundingClientRect().left),
        };
      })`);
      assert.deepEqual(rows, [
        { label: "One", queue: "", stable: true, visible: true },
        { label, queue: "排队 1", stable: true, visible: true },
      ]);
    } finally {
      if (chrome) await chrome.close();
      await new Promise(resolve => server.close(resolve));
    }
  });

  browserIt("keeps the reading position and expanded log across updates, conversation switches and memory", async () => {
    const { createServer } = require("node:http");
    const message = (id, body) => ({ id, role: "agent", kind: "text", conversation_id: "a", body });
    const step = (n) => ({
      id: "op" + n, conversation_id: "a", kind: "activity", body: "tool/call · Read", note: "文件 " + n,
      projection: { association: "bound", entry_kind: "activity", source_thread_id: "thread" },
    });
    const state = {
      active_conversation: "a", conversations: [{ id: "a", title: "长对话" }, { id: "b", title: "另一条" }],
      executor_id: "inst-a", executors: [{ id: "inst-a", label: "DSH", interactive: true, client_tools: true }],
      sessions: [{ run_id: "r", thread_id: "thread", bubble_id: "u", status: "running" }],
      activities: [{ bubble_id: "u", state: "working" }], tasks: [], cards: [],
      memory: { about: "", rules: "", log: "", preview: [], recent: [] },
      bubbles: [
        message("history", "之前的记录\n".repeat(40)),
        { ...message("u", "核对项目"), role: "user", turn_state: "running" },
        ...Array.from({ length: 40 }, (_, i) => step(i)),
        message("long", "继续阅读\n".repeat(45)),
        { ...message("other", "其他内容"), conversation_id: "b" },
      ],
    };
    const server = createServer((req, res) => {
      if (req.url === "/api/state") return res.end(JSON.stringify(state));
      if (req.url.endsWith("/activate")) {
        state.active_conversation = req.url.split("/")[3];
        return res.end();
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(agentPageHtml());
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      await waitForComposer(chrome);
      const evaluate = (expression) => chrome.evaluate(`(async () => {
        const $ = selector => document.querySelector(selector);
        const log = () => $(".step-log");
        const position = () => [$(".activity-progress").getBoundingClientRect().top, log().scrollTop];
        ${expression}
      })()`);
      assert.equal(await evaluate(`
        $("#draft").value = "补充说明\\n".repeat(4);
        $("#draft").dispatchEvent(new Event("input"));
        return $("#jump-latest").hidden && atLatest();
      `), true);
      const initial = await evaluate(`
        $(".activity-progress > summary").click();
        $(".step-body details > summary").click();
        log().scrollTop = 140;
        $(".activity-progress").scrollIntoView();
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
        return position();
      `);
      assert.equal(initial[1], 140);
      const assertPosition = ([top, logTop]) => {
        // Browser scroll offsets can be rounded to a device pixel.
        assert.ok(Math.abs(top - initial[0]) <= 1, `trail moved from ${initial[0]} to ${top}`);
        assert.equal(logTop, initial[1]);
      };
      state.bubbles.push({ id: "question", role: "agent", conversation_id: "a", kind: "card", body: "选择范围" });
      state.cards.push({ id: "card", bubble_id: "question", type: "question", status: "open",
        payload: { source: "run", items: [{ id: "scope", prompt: "范围", options: ["One", "Two"] }] } });
      await evaluate(`await refresh(); $('[value="Two"]').click(); return true;`);
      state.bubbles.splice(2, 0, step(-1));
      state.bubbles[0].body += "补录\n".repeat(10);
      assertPosition(await evaluate("await refresh(); return position();"));
      assert.equal(await evaluate(`return $("#jump-latest").dataset.label;`), "处理中");
      state.activities[0].state = "waiting";
      assert.equal(await evaluate(`await refresh(); return $("#jump-latest").dataset.label;`), "等你回答");
      await evaluate(`await openChat("b", false); return $("#chat").innerText;`);
      state.bubbles.push(message("reply", "刚刚完成"));
      state.activities = [];
      state.bubbles[1].turn_state = "done";
      state.sessions[0].status = "completed";
      state.conversations.reverse();
      assert.equal(await evaluate(`
        const before = $('#threads [data-id="a"]');
        await refresh();
        return before === $('#threads button') && !!before.querySelector('.item-pending');
      `), true);
      assertPosition(await evaluate(`await openChat("a", false); return position();`));
      assert.equal(await evaluate(`return !!$('#threads [data-id="a"] .unread-reply');`), false);
      assert.equal(await evaluate(`return $('[value="Two"]').checked && !$('[data-act="answer"]').disabled;`), true);
      assert.equal(await evaluate(`return $("#draft").value;`), "补充说明\n".repeat(4));
      assert.equal(await evaluate(`return $("#jump-latest").dataset.label;`), "有新回复");
      assertPosition(await evaluate(`
        $("#memory-toggle").click();
        await refresh();
        $("#memory-toggle").click();
        return position();
      `));
      assert.equal(await evaluate(`return $("#jump-latest").dataset.label;`), "有新回复");
      const latest = await evaluate(`
        const panel = $("#conversation");
        const distance = () => panel.scrollHeight - panel.clientHeight - panel.scrollTop;
        $("#jump-latest").click();
        // The jump control hides before the smooth scroll has finished.
        for (let n = 0; n < 120 && distance() > 1; n++) await new Promise(requestAnimationFrame);
        return { hidden: $("#jump-latest").hidden, distance: distance(),
          clipped: $('[data-message="reply"]').getBoundingClientRect().bottom - panel.getBoundingClientRect().bottom };
      `);
      assert.ok(latest.hidden && latest.distance <= 1 && latest.clipped <= 0, JSON.stringify(latest));
      state.bubbles.push({ ...message("other-reply", "后台完成"), conversation_id: "b" });
      assert.equal(await evaluate(`await refresh(); return !!$('#threads [data-id="b"] .unread-reply');`), true);
      assert.equal(await evaluate(`await openChat("b", false); return !!$('#threads .unread-reply');`), false);
      // An unsent message only blocks subsequent submissions in its own chat.
      assert.deepEqual(await evaluate(`
        const original = window.fetch;
        const sent = [];
        window.fetch = async (path, opts) => {
          if (path !== "/api/messages") return original(path, opts);
          const batch = JSON.parse(opts.body);
          sent.push([batch.conversation_id, ...batch.messages.map(m => m.text)]);
          return { ok: batch.conversation_id === "b" };
        };
        try {
          outgoing.push({ conversationId: "a", clientId: "a1", text: "A" });
          await deliverQueue("a");
          outgoing.push({ conversationId: "b", clientId: "b1", text: "B1" },
            { conversationId: "a", clientId: "a2", text: "A2" },
            { conversationId: "b", clientId: "b2", text: "B2" });
          await deliverQueue("b");
          return sent;
        } finally {
          window.fetch = original;
          outgoing = [];
        }
      `), [["a", "A"], ["b", "B1", "B2"]]);
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  browserIt("shows a reply as written and notices a chat-only executor", async () => {
    const { createServer } = require("node:http");
    const raw = "SAY\n完整回答\nNOTE\n内部记录";
    const state = {
      executor_id: "inst-a",
      executors: [{ id: "inst-a", label: "DSH", interactive: true, client_tools: false }],
      bubbles: [{
        id: "a-proto", role: "agent", kind: "text", body: raw, turn_state: "done",
        note: null,
        projection: { entry_kind: "message", delivery: "shown", association: "bound" },
      }],
      activities: [], tasks: [], cards: [],
      memory: { about: "", rules: "", log: "" },
    };
    const server = createServer((req, res) => {
      if (req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state));
      } else {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      const seen = await chrome.evaluate(`
        new Promise((resolve) => {
          const read = () => {
            const bubble = document.querySelector(".bubble.agent");
            const notice = document.querySelector("#chat-only-executor");
            if (!bubble || !notice || notice.hidden) return;
            resolve(JSON.stringify({
              answer: bubble.textContent,
              notice: notice.textContent,
            }));
          };
          const timer = setInterval(read, 50);
          setTimeout(() => { clearInterval(timer); resolve(""); }, 4000);
        })
      `);
      const page = JSON.parse(seen);
      assert.match(page.answer, /SAY/);
      assert.match(page.answer, /完整回答/);
      assert.match(page.answer, /NOTE/);
      assert.match(page.notice, /接不上助手的工具/);
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  browserIt("manages local facts through the memory page and preserves edits during polling", async () => {
    const { createServer, request } = require("node:http");
    const { agent, kernel } = await openAgent();
    await agent.postMessage("记住我在杭州工作", "fact");
    kernel.pending(kernel.starts[0].returned.run_id, "remember", { kind: "about", key: "work.location", text: "我在杭州工作" });
    await agent.poll();
    const server = await startAgentServer({ agent, pageSecret: "test-secret", port: 0, pollMs: 60000 });
    const host = createServer((req, res) => {
      const upstream = request(server.url + req.url, {
        method: req.method, headers: { ...req.headers, "x-regenic-page-secret": "test-secret" },
      }, reply => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      });
      req.pipe(upstream);
    });
    await new Promise(resolve => host.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${host.address().port}/`);
      await waitForComposer(chrome);
      const result = await chrome.evaluate(`(async () => {
        const find = label => [...document.querySelectorAll("#learned button")].find(b => b.textContent === label);
        async function wait(check) {
          for (let n = 0; n < 100; n++) {
            if (check()) return;
            await new Promise(resolve => setTimeout(resolve, 40));
          }
          throw new Error(document.querySelector("#learned").innerText);
        }
        await wait(() => document.querySelector("#chat .memory-result")?.textContent.includes("已保存记忆"));
        document.querySelector("#memory-toggle").click();
        await wait(() => find("来源"));
        find("来源").click();
        await wait(() => document.querySelector("#learned").innerText.includes("记住我在杭州工作"));
        find("编辑").click();
        document.querySelector("#learned input").value = "工作地是杭州";
        document.querySelector("#learned input").dispatchEvent(new Event("input", { bubbles: true }));
        if (!document.querySelector("#memory-save").disabled) throw new Error("Handwritten fields marked dirty");
        await new Promise(resolve => setTimeout(resolve, 2100));
        find("保存记忆").click();
        await wait(() => find("撤销更新"));
        const edited = document.querySelector("#learned").innerText.includes("工作地是杭州");
        find("撤销更新").click();
        await wait(() => !find("撤销更新"));
        find("固定").click();
        await wait(() => find("取消固定"));
        find("删除").click();
        find("确认删除").click();
        await wait(() => !document.querySelector("#learned .learned-row"));
        const select = document.querySelector("#memory-mode");
        select.value = "auto";
        select.dispatchEvent(new Event("change"));
        await wait(() => !select.disabled);
        return edited;
      })()`);
      assert.equal(result, true);
      assert.equal(agent.snapshot().memory.mode, "auto");
      assert.deepEqual(agent.snapshot().memory.facts, []);
    } finally {
      if (chrome) await chrome.close();
      await new Promise(resolve => host.close(resolve));
      await server.close();
      agent.close();
    }
  });

  browserIt("lets the user edit memory without a poll wiping the draft", async () => {
    const { createServer } = require("node:http");
    const state = {
      executor_id: "inst-a", executors: [{ id: "inst-a", label: "DSH", interactive: true }],
      bubbles: [], activities: [], tasks: [], cards: [],
      memory: { about: "时区：Asia/Shanghai", rules: "先给结论", log: "" },
    };
    const server = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state));
        return;
      }
      if (req.method === "POST" && req.url === "/api/memory") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          state.memory = { about: body.about, rules: body.rules, log: body.log };
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(state));
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(agentPageHtml());
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      await waitForComposer(chrome);
      const seen = await chrome.evaluate(`
        new Promise((resolve) => {
          const wait = (test) => new Promise((done, fail) => {
            const started = Date.now();
            const tick = () => {
              const value = test();
              if (value) return done(value);
              if (Date.now() - started > 6000) return fail(new Error("timeout"));
              setTimeout(tick, 50);
            };
            tick();
          });
          (async () => {
            await wait(() => document.querySelector("#memory-toggle"));
            document.querySelector("#memory-toggle").click();
            const rules = await wait(() => {
              const field = document.querySelector('[data-memory="rules"]');
              return field && field.value === "先给结论" ? field : null;
            });
            rules.value = "先给结论\\n不要用表情";
            rules.dispatchEvent(new Event("input", { bubbles: true }));
            await new Promise((done) => setTimeout(done, 2200));
            const kept = document.querySelector('[data-memory="rules"]').value;
            document.querySelector("#memory-save").click();
            await wait(() => document.querySelector("#memory-status")?.textContent.startsWith("已保存"));
            resolve(JSON.stringify({
              kept,
              saved: document.querySelector('[data-memory="rules"]').value,
              chatHidden: document.querySelector("#chat").hidden,
              composerHidden: document.querySelector(".composer-wrap").hidden,
              title: document.querySelector("#view-title").textContent,
            }));
          })().catch((error) => resolve(JSON.stringify({ error: String(error) })));
        })
      `);
      const page = JSON.parse(seen);
      assert.equal(page.error, undefined);
      assert.equal(page.kept, "先给结论\n不要用表情");
      assert.equal(page.saved, "先给结论\n不要用表情");
      assert.equal(page.chatHidden, true);
      assert.equal(page.composerHidden, true);
      assert.equal(page.title, "记忆");
      assert.equal(state.memory.rules, "先给结论\n不要用表情");
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  browserIt("shows a bound note on this turn and moves an unbound source to execution records", async () => {
    const { createServer } = require("node:http");
    const state = {
      executor_id: "inst-a", executors: [{ id: "inst-a", label: "DSH", interactive: true }],
      bubbles: [
        { id: "u1", role: "user", kind: "text", body: "问题", turn_state: "done", note: null },
        {
          id: "b-src-note", role: "system", kind: "source", body: "", turn_state: "done",
          note: "NOTE\n内部记录",
          projection: {
            association: "bound", display: "record", fold_note: true,
            entry_kind: "activity", delivery: "unverified", source_thread_id: "sess",
          },
        },
        {
          id: "b-src-loose", role: "system", kind: "source", body: "别人的句子", turn_state: "done",
          note: "来源会话，未归属到某一轮",
          projection: {
            association: "unbound", display: "source", entry_kind: "message",
            delivery: "unverified", source_thread_id: "sess",
          },
        },
      ],
      activities: [], tasks: [], cards: [],
      memory: { about: "", rules: "", log: "" },
    };
    const server = createServer((req, res) => {
      if (req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state));
      } else {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      const seen = await chrome.evaluate(`
        new Promise((resolve) => {
          const read = () => {
            const bound = document.querySelector('#chat [data-association="bound"]');
            const record = bound && bound.querySelector("pre");
            const entry = document.querySelector('#sources [data-nav="source"]');
            if (!bound || !record || !entry) return;
            clearInterval(timer);
            const chat = document.querySelector("#chat").innerText;
            const inChat = Boolean(document.querySelector("#chat .source-section"));
            entry.click();
            const opened = setInterval(() => {
              const loose = document.querySelector("#chat .source-section");
              if (!loose) return;
              clearInterval(opened);
              resolve(JSON.stringify({
                record: record.textContent,
                caption: bound.innerText,
                chat: chat,
                inChat: inChat,
                loose: loose.innerText,
              }));
            }, 50);
          };
          const timer = setInterval(read, 50);
          setTimeout(() => { clearInterval(timer); resolve(""); }, 4000);
        })
      `);
      const page = JSON.parse(seen);
      assert.match(page.record, /内部记录/);
      assert.equal(page.caption.includes("未归属到某一轮"), false);
      assert.equal(page.inChat, false);
      assert.equal(page.chat.includes("别人的句子"), false);
      assert.match(page.loose, /来源会话记录/);
      assert.match(page.loose, /别人的句子/);
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  browserIt("shows each bound record in the same turn", async () => {
    const { createServer } = require("node:http");
    const record = {
      association: "bound", display: "record", fold_note: true,
      entry_kind: "activity", delivery: "unverified", source_thread_id: "sess",
    };
    const state = {
      executor_id: "inst-a", executors: [{ id: "inst-a", label: "DSH", interactive: true }],
      bubbles: [
        { id: "u1", role: "user", kind: "text", body: "问题", turn_state: "done", note: null },
        {
          id: "b-src-note", role: "system", kind: "source", body: "", turn_state: "done",
          note: "NOTE\n内部记录", projection: record,
        },
        {
          id: "b-src-send", role: "system", kind: "source", body: "没有执行回执，不会在这里执行。",
          turn_state: "done", note: "SEND test:room\n草稿", projection: record,
        },
      ],
      activities: [], tasks: [], cards: [],
      memory: { about: "", rules: "", log: "" },
    };
    const server = createServer((req, res) => {
      if (req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(state));
      } else {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
      }
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${server.address().port}/`);
      const seen = await chrome.evaluate(`
        new Promise((resolve) => {
          const read = () => {
            const bound = document.querySelector('[data-association="bound"]');
            const pres = bound ? [...bound.querySelectorAll("details.raw-record pre")] : [];
            if (pres.length < 2) return;
            resolve(JSON.stringify({
              records: pres.map((pre) => pre.textContent),
              body: bound.innerText,
              caption: bound.querySelector(".source-label") ? bound.querySelector(".source-label").textContent : "",
            }));
          };
          const timer = setInterval(read, 50);
          setTimeout(() => { clearInterval(timer); resolve(""); }, 4000);
        })
      `);
      const page = JSON.parse(seen);
      assert.match(page.records[0], /内部记录/);
      assert.match(page.records[1], /草稿/);
      assert.match(page.body, /没有执行回执/);
      assert.equal(page.caption, "");
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("drains terminal run items before applying a result on a later page", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("查看结果", "paged-result");
      const runId = kernel.starts[0].returned.run_id;
      for (let seq = 1; seq <= 100; seq += 1) kernel.pushItem(runId, { seq, kind: "transcript", body: { activity: "working" } });
      kernel.pushItem(runId, { seq: 101, kind: "result", body: { summary: "完整结果" } });
      kernel.complete(runId, "");
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((item) => item.body.includes("没有收到可显示的结果")), false);
      assert.equal(agent.snapshot().bubbles.find((item) => item.client_id === "paged-result").turn_state, "running");
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.filter((item) => item.body === "完整结果").length, 1);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.filter((item) => item.body === "完整结果").length, 1);
    } finally { agent.close(); }
  });

  it("shows a clear notice once when an interactive run completes without a result", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("帮我看看", "empty-result");
    kernel.complete(kernel.starts[0].returned.run_id, "");
    await agent.poll();
    const notice = agent.snapshot().bubbles.find((bubble) => bubble.body.includes("没有收到可显示的结果"));
    assert.equal(Boolean(notice), true);
    assert.match(notice.body, /不会重新执行/);
    assert.match(notice.body, /还没有可打开的原会话/);
    assert.equal(agent.snapshot().cards.some((card) => card.type === "session" && card.payload.thread_id), false);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("没有收到可显示的结果")).length, 1);
    assert.equal(kernel.starts.length, 1);
    restarted.close();
  });

  it("marks previously archived empty results without replaying the run", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("历史任务", "old-empty");
    const runId = kernel.starts[0].returned.run_id;
    kernel.complete(runId, "");
    await agent.poll();
    agent.close();
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.prepare("DELETE FROM bubbles WHERE id = ?").run(`b-${runId}-empty`);
    db.close();
    for (let i = 0; i < 2; i += 1) {
      const restarted = new PersonalAgent({ dataDir, kernel });
      await restarted.start();
      assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("没有收到可显示的结果")).length, 1);
      restarted.close();
    }
    assert.equal(kernel.starts.length, 1);
  });

  it("projects an appended result once after restart and ignores a rewritten summary", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("帮我看看", "late-result");
    const runId = kernel.starts[0].returned.run_id;
    kernel.complete(runId, "");
    await agent.poll();
    kernel.runs.get(runId).summary = "不该采用可变摘要";
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { text: "不能当成结果的正文" } });
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("不该采用可变摘要")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("不能当成结果的正文")), false);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("没有收到可显示的结果")).length, 1);
    assert.equal(kernel.starts.length, 1);
    agent.close();
    kernel.pushItem(runId, { seq: 2, kind: "result", body: { summary: "补回的回答", source: { thread_id: "sess-9" } } });
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "补回的回答").length, 1);
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    assert.equal(kernel.starts.length, 1);
    restarted.close();
    const again = new PersonalAgent({ dataDir, kernel });
    await again.start();
    assert.equal(again.snapshot().bubbles.filter((bubble) => bubble.body === "补回的回答").length, 1);
    assert.equal(kernel.starts.length, 1);
    again.close();
  });

  it("recovers a sealed empty run after a later run on the same chain", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("先看空结果", "sealed");
    const first = kernel.starts[0];
    const runId = first.returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working", text: "进度不是最终回答" } });
    await agent.poll();
    kernel.complete(runId, "");
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("进度不是最终回答")), false);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("没有收到可显示的结果")).length, 1);
    await agent.postMessage("后一个任务", "later");
    const second = kernel.starts[1];
    assert.equal(second.chainId, first.chainId);
    kernel.complete(second.returned.run_id, "后一个回答");
    await agent.poll();
    const starts = kernel.starts.length;
    agent.close();

    kernel.pushItem(runId, {
      seq: 2,
      kind: "result",
      body: { identity: "ambiguous", summary: "不能采用的历史回答", source: { thread_id: "sess-old" } },
    });
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    const unresolved = restarted.snapshot().bubbles.find((bubble) => bubble.body.includes("没有收到可显示的结果"));
    assert.ok(unresolved);
    assert.match(unresolved.body, /原会话是 sess-old/);
    assert.match(unresolved.body, /不会重新执行/);
    assert.equal(restarted.snapshot().cards.find((card) => card.type === "session")?.payload.thread_id, "sess-old");
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("不能采用的历史回答")), false);
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("进度不是最终回答")), false);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "后一个回答").length, 1);
    assert.equal(kernel.starts.length, starts);
    restarted.close();

    kernel.pushItem(runId, { seq: 3, kind: "result", body: { summary: "补回的最终回答" } });
    const recovered = new PersonalAgent({ dataDir, kernel });
    await recovered.start();
    assert.equal(recovered.snapshot().bubbles.filter((bubble) => bubble.body === "补回的最终回答").length, 1);
    assert.equal(recovered.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    assert.equal(recovered.snapshot().bubbles.some((bubble) => bubble.body.includes("进度不是最终回答")), false);
    assert.equal(recovered.snapshot().bubbles.some((bubble) => bubble.body.includes("不能采用的历史回答")), false);
    assert.equal(recovered.snapshot().bubbles.filter((bubble) => bubble.body === "后一个回答").length, 1);
    assert.equal(kernel.starts.length, starts);
    recovered.close();
    const again = new PersonalAgent({ dataDir, kernel });
    await again.start();
    assert.equal(again.snapshot().bubbles.filter((bubble) => bubble.body === "补回的最终回答").length, 1);
    assert.equal(kernel.starts.length, starts);
    again.close();
  });

  it("keeps a superseded empty run unresolved when only the session is known", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("先看空结果", "sealed-source");
    const first = kernel.starts[0];
    const runId = first.returned.run_id;
    kernel.complete(runId, "");
    await agent.poll();
    await agent.postMessage("后一个任务", "later-source");
    kernel.complete(kernel.starts[1].returned.run_id, "后一个回答");
    await agent.poll();
    const starts = kernel.starts.length;
    kernel.pushItem(runId, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-old", output: "unresolved" },
    });
    kernel.pushThreadEvent("sess-old", {
      record_class: "utterance",
      purpose: "message",
      body_text: "不能归属的句子",
      event: { id: "evt-loose", ingested_at: "2026-12-18T04:00:00.000Z", occurred_at: "2026-12-18T04:00:00.000Z" },
    });
    await agent.poll();
    const notice = agent.snapshot().bubbles.find((bubble) => bubble.body.includes("没有收到可显示的结果"));
    assert.match(notice.body, /原会话是 sess-old/);
    assert.match(notice.body, /不会重新执行/);
    assert.equal(agent.snapshot().cards.find((card) => card.id === `card-${runId}-empty`).payload.thread_id, "sess-old");
    const loose = agent.snapshot().bubbles.find((bubble) => bubble.body === "不能归属的句子");
    assert.equal(loose.kind, "source");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "agent" && bubble.body === "不能归属的句子"), false);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "后一个回答").length, 1);
    assert.equal(kernel.starts.length, starts);
    agent.close();
  });

  it("acknowledges an attributed message without claiming final delivery", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("先看空结果", "sealed-link");
    const runId = kernel.starts[0].returned.run_id;
    kernel.complete(runId, "");
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("没有收到可显示的结果")).length, 1);
    const starts = kernel.starts.length;
    kernel.pushItem(runId, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-sealed", output: "unresolved", request_id: "prompt-sealed" },
    });
    kernel.pushThreadEvent("sess-sealed", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      request_id: "prompt-sealed",
      body_text: "核对上的回答",
      event: { id: "evt-sealed", ingested_at: "2026-12-18T04:10:00.000Z", occurred_at: "2026-12-18T04:10:00.000Z" },
    });
    kernel.pushThreadEvent("sess-sealed", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      body_text: "核对上的回答",
      event: { id: "evt-sealed-twin", ingested_at: "2026-12-18T04:11:00.000Z", occurred_at: "2026-12-18T04:11:00.000Z" },
    });
    await agent.poll();
    const answer = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-sealed");
    assert.equal(answer.kind, "text");
    assert.equal(answer.role, "agent");
    assert.equal(answer.body, "核对上的回答");
    const twin = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-sealed-twin");
    assert.equal(twin.kind, "source");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "核对上的回答").length, 2);
    assert.equal(kernel.starts.length, starts);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "核对上的回答").length, 2);
    assert.equal(kernel.starts.length, starts);
    agent.close();
  });

  for (const scenario of ["late source", "second summary", "page boundary", "identical messages"]) {
    it("projects sealed replies in order across " + scenario, async () => {
      const { agent, kernel, dataDir } = await openAgent();
      let current = agent;
      try {
        await agent.postMessage("check", "recovery");
        const id = kernel.starts[0].returned.run_id;
        kernel.complete(id, "");
        await agent.poll();
        kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "dsh:s", request_id: "req" } });
        const firstLinked = scenario === "late source" || scenario === "identical messages";
        kernel.pushItem(id, { seq: 2, kind: "result", body: {
          summary: "正式回答", ...(firstLinked ? { evidence_event_ids: ["m1"] } : {}),
        } });
        const expected = ["正式回答"];
        if (scenario !== "late source") {
          const split = scenario === "page boundary";
          if (split) {
            for (let seq = 3; seq <= 100; seq++) kernel.pushItem(id, { seq, kind: "transcript", body: {} });
          }
          const second = scenario === "identical messages" ? "正式回答" : "补充说明";
          expected.push(second);
          kernel.pushItem(id, { seq: split ? 101 : 3, kind: "result", body: {
            summary: "" + second, evidence_event_ids: ["m2"],
          } });
        }
        await agent.poll();
        if (scenario === "late source") {
          kernel.pushThreadEvent("dsh:s", assistantLine("m1", "SAY\n正式回答\nNOTE\n内部记录", "req", "2026-12-18T03:56:00.000Z"));
        }
        const check = () => {
          const answers = current.snapshot().bubbles.filter(b => b.role === "agent" && b.kind === "text" && b.id !== "welcome");
          assert.deepEqual(answers.map(b => b.body), expected);
          if (firstLinked) assert.equal(answers[0].id, "b-src-m1");
          if (expected.length > 1) assert.equal(answers[1].id, "b-src-m2");
          assert.equal(kernel.starts.length, 1);
        };
        if (scenario === "page boundary") {
          agent.close();
          current = new PersonalAgent({ dataDir, kernel });
          await current.start();
        } else await agent.poll();
        check();
        current.close();
        current = new PersonalAgent({ dataDir, kernel });
        await current.start();
        check();
      } finally {
        current.close();
      }
    });
  }

  it("reads a result that arrives on the next poll and keeps the same order", async () => {
    const expected = ["正式回答", "补充说明"];
    const deliver = async (split) => {
      const { agent, kernel, dataDir } = await openAgent();
      let current = agent;
      try {
        await agent.postMessage("check", "split-results");
        const id = kernel.starts[0].returned.run_id;
        kernel.complete(id, "");
        await agent.poll();
        kernel.pushItem(id, { seq: 1, kind: "result", body: { summary: "正式回答", evidence_event_ids: ["m1"] } });
        if (!split) {
          kernel.pushItem(id, { seq: 2, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
        }
        await agent.poll();
        if (split) {
          kernel.pushItem(id, { seq: 2, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
          await agent.poll();
        }
        kernel.pushItem(id, { seq: 3, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
        await agent.poll();
        const answers = () => current.snapshot().bubbles.filter((bubble) => bubble.role === "agent" && bubble.kind === "text" && bubble.id !== "welcome");
        assert.deepEqual(answers().map((bubble) => bubble.body), expected);
        assert.deepEqual(answers().map((bubble) => bubble.id), ["b-src-m1", "b-src-m2"]);
        assert.equal(kernel.starts.length, 1);
        current.close();
        current = new PersonalAgent({ dataDir, kernel });
        await current.start();
        assert.deepEqual(answers().map((bubble) => bubble.body), expected);
        assert.deepEqual(answers().map((bubble) => bubble.id), ["b-src-m1", "b-src-m2"]);
        assert.equal(kernel.starts.length, 1);
      } finally {
        current.close();
      }
    };
    await deliver(false);
    await deliver(true);
  });

  it("does not show a terminal summary again when result messages already name it", async () => {
    const orders = ["together", "summary already shown"];
    const seen = [];
    for (const order of orders) {
      const { agent, kernel } = await openAgent();
      try {
        await agent.postMessage("check", "summary-" + order);
        const id = kernel.starts[0].returned.run_id;
        const results = () => {
          kernel.pushItem(id, { seq: 1, kind: "result", body: { summary: "正式回答", evidence_event_ids: ["m1"] } });
          kernel.pushItem(id, { seq: 2, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
          kernel.pushItem(id, { seq: 3, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m-copy"] } });
        };
        kernel.complete(id, "补充说明");
        if (order === "summary already shown") {
          await agent.poll();
          assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "补充说明").length, 1);
        }
        results();
        await agent.poll();
        const answers = agent.snapshot().bubbles.filter((bubble) => bubble.role === "agent" && bubble.kind === "text" && bubble.id !== "welcome");
        seen.push(answers.map((bubble) => bubble.body + "@" + bubble.id));
        assert.equal(kernel.starts.length, 1);
        assert.equal(agent.snapshot().tasks.length, 0);
      } finally {
        agent.close();
      }
    }
    assert.deepEqual(seen[0], ["正式回答@b-src-m1", "补充说明@b-src-m2", "补充说明@b-src-m-copy"]);
    assert.deepEqual(seen[0], seen[1]);
  });

  it("keeps client-tool cards when a result message already names the answer", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("确认，记住我周五不在", "keep-actions");
      const id = kernel.starts[0].returned.run_id;
      kernel.pushItem(id, { seq: 1, kind: "result", body: { summary: "可见回答", evidence_event_ids: ["m1"] } });
      kernel.pending(id, "ask_user", { questions: [{ prompt: "继续吗？", options: ["继续"] }] });
      kernel.pending(id, "send_message", { thread_id: "demo:room", text: "草稿" });
      kernel.pending(id, "remember", { kind: "rule", text: "周五不在" });
      await current.poll();
      const waiting = kernel.runs.get(id);
      waiting.summary = "可见回答";
      await current.poll();
      const question = current.snapshot().cards.find((card) => card.type === "question");
      const send = current.snapshot().cards.find((card) => card.type === "send");
      assert.equal(question.status, "open");
      assert.equal(current.snapshot().bubbles.find((bubble) => bubble.id === question.bubble_id).body, "继续吗？");
      assert.equal(send.payload.text, "草稿");
      assert.equal(current.snapshot().bubbles.find((bubble) => bubble.id === send.bubble_id).kind, "card");
      assert.equal(current.snapshot().memory.facts[0].text, "周五不在");
      assert.deepEqual(agentAnswers(current), ["可见回答"]);
      assert.equal(kernel.starts.length, 1);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.equal(current.snapshot().cards.find((card) => card.id === question.id).status, "open");
      assert.equal(current.snapshot().bubbles.find((bubble) => bubble.id === question.bubble_id).body, "继续吗？");
      assert.equal(current.snapshot().cards.find((card) => card.id === send.id).payload.text, "草稿");
      assert.equal(current.snapshot().memory.facts[0].text, "周五不在");
      assert.deepEqual(agentAnswers(current), ["可见回答"]);
      assert.equal(kernel.starts.length, 1);
    } finally {
      current.close();
    }
  });

  it("shows a bound source reply as written and does not run its words", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await agent.postMessage("看协议", "proto");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      await agent.poll();
      const starts = kernel.starts.length;
      const memory = agent.snapshot().memory;
      kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-proto", request_id: "prompt-proto" } });
      kernel.pushThreadEvent("sess-proto", assistantLine(
        "evt-proto",
        "SAY\n完整回答\nNOTE\n内部记录\nSEND demo:room\n不要发出\nTASK 不要建\n不要做",
        "prompt-proto",
        "2026-12-18T06:00:00.000Z",
      ));
      await agent.poll();
      const answer = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-proto");
      assert.equal(answer.kind, "text");
      assert.equal(answer.role, "agent");
      assert.equal(answer.body, "SAY\n完整回答\nNOTE\n内部记录\nSEND demo:room\n不要发出\nTASK 不要建\n不要做");
      assert.equal(answer.note, null);
      assert.equal(agent.snapshot().cards.some((card) => card.type === "send"), false);
      assert.equal(agent.snapshot().tasks.length, 0);
      assert.deepEqual(agent.snapshot().memory, memory);
      assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${id}-empty`).body, /最终结果仍未确认/);
      assert.equal(kernel.starts.length, starts);
      assert.equal(kernel.replies.length, 0);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("完整回答")).length, 1);
      assert.equal(kernel.starts.length, starts);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      const restored = current.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-proto");
      assert.equal(restored.body, answer.body);
      assert.equal(restored.note, null);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("reads a result appended after quiet polls, a page break, and a restart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await agent.postMessage("check", "quiet-gap");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      await agent.poll();
      kernel.pushItem(id, { seq: 1, kind: "result", body: { summary: "正式回答", evidence_event_ids: ["m1"] } });
      await agent.poll();
      await agent.poll();
      await agent.poll();
      assert.deepEqual(agentAnswers(agent), ["正式回答"]);
      for (let seq = 2; seq <= 101; seq += 1) kernel.pushItem(id, { seq, kind: "transcript", body: {} });
      kernel.pushItem(id, { seq: 102, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
      await agent.poll();
      kernel.pushItem(id, { seq: 103, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
      await agent.poll();
      assert.deepEqual(agentAnswers(agent), ["正式回答", "补充说明"]);
      assert.deepEqual(agentAnswers(agent, true), ["b-src-m1", "b-src-m2"]);
      assert.equal(kernel.starts.length, 1);
      current.close();
      kernel.pushItem(id, { seq: 104, kind: "result", body: { summary: "再补一句", evidence_event_ids: ["m3"] } });
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.deepEqual(agentAnswers(current), ["正式回答", "补充说明", "再补一句"]);
      assert.equal(kernel.starts.length, 1);
    } finally {
      current.close();
    }
  });

  it("shows a source reply as written when the request binding arrives later", async () => {
    const raw = "SAY\n完整回答\nNOTE\n内部记录\nSEND demo:room\n不要发出";
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await agent.postMessage("晚绑定", "late-bind");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-late", output: "unresolved" } });
      await agent.poll();
      const starts = kernel.starts.length;
      const memory = agent.snapshot().memory;
      kernel.pushThreadEvent("sess-late", assistantLine("evt-late", raw, "prompt-late", "2026-12-18T06:10:00.000Z"));
      await agent.poll();
      const loose = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-late");
      assert.equal(loose.kind, "source");
      assert.equal(loose.body, raw);
      kernel.pushItem(id, { seq: 2, kind: "source", body: { thread_id: "sess-late", request_id: "prompt-late" } });
      await agent.poll();
      const answer = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-late");
      assert.equal(answer.kind, "text");
      assert.equal(answer.role, "agent");
      assert.equal(answer.body, raw);
      assert.equal(answer.note, null);
      assert.equal(agent.snapshot().cards.some((card) => card.type === "send"), false);
      assert.equal(agent.snapshot().tasks.length, 0);
      assert.deepEqual(agent.snapshot().memory, memory);
      assert.equal(kernel.starts.length, starts);
      assert.equal(kernel.replies.length, 0);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      const restored = current.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-late");
      assert.equal(restored.body, raw);
      assert.equal(restored.note, null);
      assert.equal(restored.role, "agent");
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("shows NOTE and QUIET source lines as written", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("静默", "silent");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-silent", request_id: "prompt-silent" } });
      await agent.poll();
      const starts = kernel.starts.length;
      kernel.pushThreadEvent("sess-silent", assistantLine("evt-note", "NOTE\n内部记录", "prompt-silent", "2026-12-18T06:20:00.000Z"));
      kernel.pushThreadEvent("sess-silent", assistantLine("evt-quiet", "QUIET", "prompt-silent", "2026-12-18T06:21:00.000Z"));
      kernel.pushThreadEvent("sess-silent", assistantLine("evt-plain", "请看 NOTE 的说明", "prompt-silent", "2026-12-18T06:22:00.000Z"));
      await agent.poll();
      const note = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-note");
      const quiet = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-quiet");
      const plain = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-plain");
      assert.equal(note.kind, "text");
      assert.equal(note.role, "agent");
      assert.equal(note.body, "NOTE\n内部记录");
      assert.equal(note.projection.association, "bound");
      assert.equal(quiet.kind, "text");
      assert.equal(quiet.body, "QUIET");
      assert.equal(plain.kind, "text");
      assert.equal(plain.role, "agent");
      assert.equal(plain.body, "请看 NOTE 的说明");
      assert.equal(kernel.starts.length, starts);
      assert.equal(agent.snapshot().tasks.length, 0);
    } finally {
      agent.close();
    }
  });

  it("stops a live chat turn and ends it once the kernel confirms", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("慢慢查", "stop-turn");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working" } });
      await agent.poll();
      const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "stop-turn");
      assert.equal(agent.snapshot().activities[0].state, "working");
      kernel.leaveStopRunning = true;
      await agent.stopTurn(bubble.id);
      assert.deepEqual(kernel.stops, [runId]);
      assert.equal(agent.snapshot().activities[0].stopping, true);
      kernel.runs.get(runId).status = "cancelled";
      await agent.poll();
      assert.deepEqual(agent.snapshot().activities, []);
      assert.equal(agent.snapshot().sessions.find((item) => item.run_id === runId).status, "cancelled");
      await agent.stopTurn(bubble.id);
      assert.equal(kernel.stops.length, 1);
      assert.equal(kernel.starts.length, 1);
    } finally {
      agent.close();
    }
  });

  it("waits for Core to honor history before the one-time step reread", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.history = false;
      await agent.postMessage("看历史", "history-gate");
      const id = kernel.starts[0].returned.run_id;
      kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-history", output: "unresolved" } });
      await agent.poll();
      await agent.poll();
      assert.equal(kernel.activityReads.some((read) => read.history), false);
      assert.equal(agent.store.meta("activity_steps_v4"), null);
      kernel.history = true;
      agent.coreHistory = null;
      await agent.poll();
      assert.equal(kernel.activityReads.some((read) => read.threadId === "sess-history" && read.history && read.after === null), true);
      assert.equal(agent.store.meta("activity_steps_v4"), "1");
    } finally {
      agent.close();
    }
  });

  it("keeps one bubble when the same source step is revised", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.postMessage("看修订", "revise-step");
      const id = kernel.starts[0].returned.run_id;
      kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-revise", output: "unresolved" } });
      kernel.pushThreadEvent("sess-revise", {
        record_class: "activity",
        native_type: "thinkingMessage",
        body_text: "先想一步",
        event: {
          id: "evt-think-1",
          external_id: "cursor:agent.0.thinking.0",
          ingested_at: "2026-12-16T07:00:01.000Z",
          occurred_at: "2026-12-16T07:00:01.000Z",
        },
      });
      kernel.pushThreadEvent("sess-revise", {
        record_class: "activity",
        native_type: "thinkingMessage",
        body_text: "先想一步，再调用工具",
        event: {
          id: "evt-think-2",
          external_id: "cursor:agent.0.thinking.0",
          ingested_at: "2026-12-16T07:00:02.000Z",
          occurred_at: "2026-12-16T07:00:02.000Z",
        },
      });
      await agent.poll();
      const steps = agent.snapshot().bubbles.filter((bubble) => bubble.kind === "activity" && bubble.body.includes("先想一步"));
      assert.equal(steps.length, 1);
      assert.equal(steps[0].body, "thinkingMessage · 先想一步，再调用工具");
      assert.equal(steps[0].projection.association, "bound");
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(join(dataDir, "agent.db"));
      db.prepare(`INSERT INTO bubbles (id, role, kind, body, client_id, task_id, turn_state, note, client_request_id, steer_run_id, start_request, seq, created_at)
        VALUES (?, 'system', 'activity', ?, NULL, NULL, 'done', NULL, NULL, NULL, NULL, NULL, ?)`).run(
        "b-act-evt-think-2",
        "thinkingMessage · 先想一步，再调用工具",
        "2026-12-16T07:00:02.000Z",
      );
      db.prepare("DELETE FROM meta WHERE key = ?").run("activity_steps_v4");
      db.close();
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === "b-act-evt-think-2"), false);
      assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("先想一步")).length, 1);
    } finally {
      agent.close();
    }
  });

  it("keeps a revised step on the turn where it first appeared", async () => {
    let now = Date.parse("2026-12-16T07:00:00.000Z");
    const { agent, kernel } = await openAgent(() => new Date(now));
    try {
      await agent.postMessage("先看文件", "step-first");
      const first = kernel.starts[0].returned.run_id;
      kernel.pushItem(first, { seq: 1, kind: "source", body: { thread_id: "sess-step-order", output: "unresolved" } });
      await agent.poll();
      kernel.complete(first, "三个文件");
      await agent.poll();
      now += 2000;
      await agent.postMessage("再问午饭", "step-second");
      const second = kernel.starts[1].returned.run_id;
      kernel.pushItem(second, { seq: 1, kind: "source", body: { thread_id: "sess-step-order", output: "unresolved" } });
      await agent.poll();
      kernel.pushThreadEvent("sess-step-order", {
        record_class: "activity",
        native_type: "thinkingMessage",
        body_text: "上一轮的思考修订",
        event: {
          id: "evt-step-late",
          external_id: "cursor:agent.0.thinking.0",
          ingested_at: "2026-12-16T07:00:03.000Z",
          occurred_at: "2026-12-16T07:00:03.000Z",
        },
      });
      kernel.pushThreadEvent("sess-step-order", {
        record_class: "activity",
        native_type: "thinkingMessage",
        body_text: "上一轮的思考",
        event: {
          id: "evt-step-early",
          external_id: "cursor:agent.0.thinking.0",
          ingested_at: "2026-12-16T07:00:01.000Z",
          occurred_at: "2026-12-16T07:00:01.000Z",
        },
      });
      await agent.poll();
      await agent.poll();
      const firstBubble = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "step-first");
      const secondBubble = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "step-second");
      const step = agent.snapshot().bubbles.find((bubble) => bubble.kind === "activity" && bubble.body.includes("上一轮的思考"));
      assert.equal(step.body, "thinkingMessage · 上一轮的思考修订");
      assert.equal(step.created_at.startsWith(firstBubble.created_at), true);
      assert.equal(step.created_at.startsWith(secondBubble.created_at), false);
    } finally {
      agent.close();
    }
  });

  it("shows a session step on the turn whose window contains it", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("看步骤", "window-step");
      const id = kernel.starts[0].returned.run_id;
      kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-window", output: "unresolved" } });
      await agent.poll();
      kernel.pushThreadEvent("sess-window", {
        record_class: "activity",
        native_type: "tool/call",
        body_text: "shell",
        event: { id: "evt-window-step", ingested_at: "2026-12-16T07:00:01.000Z", occurred_at: "2026-12-16T07:00:01.000Z" },
      });
      await agent.poll();
      const step = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-act-evt-window-step");
      assert.equal(step.projection.association, "bound");
      assert.equal(step.body.includes("来源会话"), false);
      kernel.complete(id, "做完了");
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "agent" && bubble.body === "做完了"), true);
    } finally {
      agent.close();
    }
  });

  it("binds a NOTE when the request id arrives later", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("晚记录", "late-note");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-note", output: "unresolved" } });
      await agent.poll();
      kernel.pushThreadEvent("sess-note", assistantLine("evt-late-note", "NOTE\n内部记录", "prompt-note", "2026-12-18T06:25:00.000Z"));
      await agent.poll();
      const loose = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-late-note");
      assert.equal(loose.kind, "source");
      assert.equal(loose.projection.association, "unbound");
      kernel.pushItem(id, { seq: 2, kind: "source", body: { thread_id: "sess-note", request_id: "prompt-note" } });
      await agent.poll();
      const note = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-late-note");
      assert.equal(note.projection.association, "bound");
      assert.equal(note.body, "NOTE\n内部记录");
      assert.equal(note.role, "agent");
      assert.equal(kernel.starts.length, 1);
      assert.equal(agent.snapshot().tasks.length, 0);
    } finally {
      agent.close();
    }
  });

  it("revises a cited message only when the revision is newer", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await agent.postMessage("修订", "revise");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      await agent.poll();
      kernel.pushItem(id, { seq: 1, kind: "result", body: { summary: "第一版", evidence_event_ids: ["m1"], revision: 1 } });
      kernel.pushItem(id, { seq: 2, kind: "result", body: { summary: "补充", evidence_event_ids: ["m2"], revision: 1 } });
      await agent.poll();
      kernel.pushItem(id, { seq: 3, kind: "result", body: { summary: "不该覆盖", evidence_event_ids: ["m1"], revision: 1 } });
      kernel.pushItem(id, { seq: 4, kind: "result", body: { summary: "旧版", evidence_event_ids: ["m1"], revision: 0 } });
      kernel.pushItem(id, { seq: 5, kind: "result", body: { summary: "旧补充", evidence_event_ids: ["m2"], revision: 1 } });
      await agent.poll();
      assert.deepEqual(agentAnswers(agent), ["第一版", "补充"]);
      kernel.pushItem(id, { seq: 6, kind: "result", body: { summary: "第二版", evidence_event_ids: ["m1"], revision: 2 } });
      kernel.pushItem(id, { seq: 7, kind: "result", body: { summary: "补充修订", evidence_event_ids: ["m2"], revision: 3 } });
      kernel.pushItem(id, { seq: 8, kind: "result", body: { summary: "补充修订", evidence_event_ids: ["m-copy"], revision: 1 } });
      await agent.poll();
      assert.deepEqual(agentAnswers(agent), ["第二版", "补充修订", "补充修订"]);
      assert.deepEqual(agentAnswers(agent, true), ["b-src-m1", "b-src-m2", "b-src-m-copy"]);
      assert.equal(kernel.starts.length, 1);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.deepEqual(agentAnswers(current), ["第二版", "补充修订", "补充修订"]);
      assert.equal(kernel.starts.length, 1);
    } finally {
      current.close();
    }
  });

  it("hides a cited message when a newer revision has no visible text", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("撤回", "withdraw");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      await current.poll();
      kernel.pushItem(id, { seq: 1, kind: "result", body: { summary: "第一版", evidence_event_ids: ["m1"], revision: 1 } });
      await current.poll();
      assert.deepEqual(agentAnswers(current), ["第一版"]);
      kernel.pushItem(id, { seq: 2, kind: "result", body: { summary: "QUIET", evidence_event_ids: ["m1"], revision: 2 } });
      await current.poll();
      assert.deepEqual(agentAnswers(current), []);
      kernel.pushItem(id, { seq: 3, kind: "result", body: { summary: "第一版", evidence_event_ids: ["m1"], revision: 1 } });
      await current.poll();
      assert.deepEqual(agentAnswers(current), []);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.deepEqual(agentAnswers(current), []);
      kernel.pushItem(id, { seq: 4, kind: "result", body: { summary: "第一版", evidence_event_ids: ["m1"], revision: 1 } });
      await current.poll();
      assert.deepEqual(agentAnswers(current), []);
      kernel.pushItem(id, { seq: 5, kind: "result", body: { summary: "第三版", evidence_event_ids: ["m1"], revision: 3 } });
      await current.poll();
      assert.deepEqual(agentAnswers(current), ["第三版"]);
      assert.equal(kernel.starts.length, 1);
    } finally {
      current.close();
    }
  });

  it("replaces every paragraph of a revised message", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await agent.postMessage("分段", "parts");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      await agent.poll();
      kernel.pushItem(id, {
        seq: 1,
        kind: "result",
        body: { summary: "first\nnext", evidence_event_ids: ["m1"], revision: 1 },
      });
      kernel.pushItem(id, {
        seq: 2,
        kind: "result",
        body: { summary: "old", evidence_event_ids: ["m2"], revision: 1 },
      });
      await agent.poll();
      assert.deepEqual(agentAnswers(agent), ["first\nnext", "old"]);
      kernel.pushItem(id, {
        seq: 3,
        kind: "result",
        body: { summary: "revised\nnew", evidence_event_ids: ["m1"], revision: 2 },
      });
      kernel.pushItem(id, {
        seq: 4,
        kind: "result",
        body: { summary: "first\nnext", evidence_event_ids: ["m1"], revision: 1 },
      });
      kernel.pushItem(id, {
        seq: 5,
        kind: "result",
        body: { summary: "only", evidence_event_ids: ["m2"], revision: 2 },
      });
      kernel.pushItem(id, {
        seq: 6,
        kind: "result",
        body: { summary: "only", evidence_event_ids: ["m-copy"], revision: 1 },
      });
      await agent.poll();
      assert.deepEqual(agentAnswers(agent), ["revised\nnew", "only", "only"]);
      assert.equal(kernel.starts.length, 1);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.deepEqual(agentAnswers(current), ["revised\nnew", "only", "only"]);
      assert.equal(kernel.starts.length, 1);
    } finally {
      current.close();
    }
  });

  it("keeps the protocol record on the first paragraph of a cited reply", async () => {
    const raw = "SAY\nfirst\nSAY\nnext\nNOTE\n内部记录";
    for (const order of ["source", "result"]) {
      const { agent, kernel, dataDir } = await openAgent();
      let current = agent;
      try {
        await current.postMessage("分段记录", "parts-note-" + order);
        const id = kernel.starts[0].returned.run_id;
        kernel.complete(id, "");
        kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-parts", request_id: "prompt-parts" } });
        await current.poll();
        const deliverSource = () => kernel.pushThreadEvent("sess-parts", assistantLine(
          "evt-parts", raw, "prompt-parts", "2026-12-18T06:40:00.000Z",
        ));
        const deliverResult = () => kernel.pushItem(id, {
          seq: 2, kind: "result", body: { summary: raw, evidence_event_ids: ["evt-parts"] },
        });
        if (order === "source") {
          deliverSource();
          await current.poll();
          deliverResult();
        } else {
          deliverResult();
          await current.poll();
          deliverSource();
        }
        await current.poll();
        const answer = current.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-parts");
        assert.equal(answer.body, raw, order);
        assert.deepEqual(agentAnswers(current), [raw], order);
        assert.equal(kernel.starts.length, 1, order);
        assert.equal(current.snapshot().tasks.length, 0, order);
        current.close();
        current = new PersonalAgent({ dataDir, kernel });
        await current.start();
        const restored = current.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-parts");
        assert.equal(restored.body, raw, order);
        assert.equal(kernel.starts.length, 1, order);
      } finally {
        current.close();
      }
    }
  });

  it("keeps fenced protocol words in the answer and does not run them", async () => {
    const fenced = ["示例代码", "```", "NOTE", "内容", "```"].join("\n");
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("代码", "fence");
      const id = kernel.starts[0].returned.run_id;
      kernel.complete(id, "");
      kernel.pushItem(id, { seq: 1, kind: "source", body: { thread_id: "sess-fence", request_id: "prompt-fence" } });
      await agent.poll();
      const starts = kernel.starts.length;
      const memory = agent.snapshot().memory;
      kernel.pushThreadEvent("sess-fence", assistantLine("evt-fence", fenced, "prompt-fence", "2026-12-18T06:30:00.000Z"));
      kernel.pushThreadEvent("sess-fence", assistantLine("evt-send", "SEND test:room\n草稿", "prompt-fence", "2026-12-18T06:31:00.000Z"));
      await agent.poll();
      const code = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-fence");
      const send = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-send");
      assert.equal(code.kind, "text");
      assert.equal(code.role, "agent");
      assert.equal(code.body, fenced);
      assert.equal(send.kind, "text");
      assert.equal(send.role, "agent");
      assert.equal(send.body, "SEND test:room\n草稿");
      assert.equal(send.projection.association, "bound");
      assert.equal(agent.snapshot().cards.some((card) => card.type === "send"), false);
      assert.equal(agent.snapshot().tasks.length, 0);
      assert.deepEqual(agent.snapshot().memory, memory);
      assert.equal(kernel.starts.length, starts);
      assert.equal(kernel.replies.length, 0);
    } finally {
      agent.close();
    }
  });

  it("does not run a mixed indent or indented fence example", async () => {
    const mixed = ["示例代码：", "", " \tREMEMBER rule", "    测试"].join("\n");
    const indentedClose = ["示例", "~~~", "    ~~~", "REMEMBER rule", "测试", "~~~"].join("\n");
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("混合缩进", "mixed-indent");
      const memory = agent.snapshot().memory;
      kernel.complete(kernel.starts[0].returned.run_id, mixed);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === mixed), true);
      await agent.postMessage("缩进围栏", "indented-fence");
      kernel.complete(kernel.starts[1].returned.run_id, indentedClose);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === indentedClose), true);
      assert.deepEqual(agent.snapshot().memory, memory);
      assert.equal(agent.snapshot().tasks.length, 0);
      assert.equal(agent.snapshot().cards.some((card) => card.type === "send"), false);
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.replies.length, 0);
    } finally {
      agent.close();
    }
  });

  it("does not run an indented code example", async () => {
    const indented = ["示例代码：", "", "    REMEMBER rule", "    仅供示例"].join("\n");
    const listed = ["- 示例代码：", "", "    REMEMBER rule", "    仅供示例"].join("\n");
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("示例", "indented-code");
      const memory = agent.snapshot().memory;
      kernel.complete(kernel.starts[0].returned.run_id, indented);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === indented), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "示例代码："), false);
      await agent.postMessage("列表", "indented-list");
      kernel.complete(kernel.starts[1].returned.run_id, listed);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === listed), true);
      assert.deepEqual(agent.snapshot().memory, memory);
      assert.equal(agent.snapshot().tasks.length, 0);
      assert.equal(agent.snapshot().cards.some((card) => card.type === "send"), false);
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.replies.length, 0);
    } finally {
      agent.close();
    }
  });

  it("does not run a nested fence example", async () => {
    const sample = ["~~~~markdown", "~~~", "REMEMBER rule", "仅供示例", "~~~", "~~~~"].join("\n");
    const ticks = ["````", "```", "NOTE", "内容", "```", "````"].join("\n");
    const quoted = ["> REMEMBER rule", "> 仅供示例"].join("\n");
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("示例", "nested-fence");
      const id = kernel.starts[0].returned.run_id;
      const memory = agent.snapshot().memory;
      kernel.complete(id, sample);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === sample), true);
      assert.deepEqual(agent.snapshot().memory, memory);
      assert.equal(agent.snapshot().tasks.length, 0);
      assert.equal(agent.snapshot().cards.some((card) => card.type === "send"), false);
      await agent.postMessage("反引号", "nested-ticks");
      kernel.complete(kernel.starts[1].returned.run_id, `${ticks}\n${quoted}`);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === `${ticks}\n${quoted}`), true);
      assert.deepEqual(agent.snapshot().memory, memory);
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.replies.length, 0);
    } finally {
      agent.close();
    }
  });

  it("keeps two cited messages and does not treat the first as the final result", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("先看空结果", "two-messages");
    const runId = kernel.starts[0].returned.run_id;
    kernel.complete(runId, "");
    await agent.poll();
    const starts = kernel.starts.length;
    kernel.pushItem(runId, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-two", output: "unresolved", request_id: "prompt-two" },
    });
    kernel.pushItem(runId, { seq: 2, kind: "result", body: { evidence_event_ids: ["evt-progress"] } });
    kernel.pushThreadEvent("sess-two", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      request_id: "prompt-two",
      body_text: "正在查资料",
      event: { id: "evt-progress", ingested_at: "2026-12-18T05:10:00.000Z", occurred_at: "2026-12-18T05:10:00.000Z" },
    });
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-progress").body, "正在查资料");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("最终结果仍未确认")), true);
    kernel.pushThreadEvent("sess-two", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      request_id: "prompt-two",
      body_text: "完整回答",
      event: { id: "evt-final", ingested_at: "2026-12-18T05:11:00.000Z", occurred_at: "2026-12-18T05:11:00.000Z" },
    });
    await agent.poll();
    // The earlier citation and message were delivered before a final item existed.
    assert.match(agent.snapshot().bubbles.find((b) => b.id === `b-${runId}-empty`).body, /最终结果仍未确认/);
    kernel.pushItem(runId, { seq: 3, kind: "result", body: { summary: "完整回答", evidence_event_ids: ["evt-final"] } });
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((b) => b.id === `b-${runId}-empty`), false);
    const progress = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-progress");
    const finalAnswer = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-final");
    assert.equal(progress.body, "正在查资料");
    assert.equal(finalAnswer.body, "完整回答");
    assert.equal(finalAnswer.kind, "text");
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "正在查资料" || bubble.body === "完整回答").length, 2);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    assert.equal(kernel.starts.length, starts);
    agent.close();
  });

  it("keeps the same request id inside the session that received it", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("第一件", "scope-a");
    const runA = kernel.starts[0].returned.run_id;
    kernel.complete(runA, "");
    await agent.poll();
    await agent.postMessage("第二件", "scope-b");
    const runB = kernel.starts[1].returned.run_id;
    kernel.complete(runB, "");
    await agent.poll();
    const starts = kernel.starts.length;
    kernel.pushItem(runA, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-a", output: "unresolved", request_id: "prompt-shared" },
    });
    kernel.pushItem(runB, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-b", output: "unresolved", request_id: "prompt-shared" },
    });
    kernel.pushItem(runB, { seq: 2, kind: "result", body: { evidence_event_ids: ["evt-b"], association: "bound", request_id: "prompt-shared", thread_id: "sess-b" } });
    kernel.pushThreadEvent("sess-b", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      request_id: "prompt-shared",
      body_text: "只属于第二件",
      event: { id: "evt-b", ingested_at: "2026-12-18T05:20:00.000Z", occurred_at: "2026-12-18T05:20:00.000Z" },
    });
    await agent.poll();
    const answer = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-b");
    const first = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "scope-a");
    const second = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "scope-b");
    assert.equal(answer.kind, "text");
    assert.equal(answer.projection.association, "bound");
    assert.equal(answer.created_at.startsWith(second.created_at), true);
    assert.equal(answer.created_at.startsWith(first.created_at), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${runA}-empty`), true);
    assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${runB}-empty`).body, /最终结果仍未确认/);
    assert.equal(kernel.starts.length, starts);
    agent.close();
  });

  it("projects an unproven source as unresolved and continues without rerunning", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("去看一下", "unproven");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working", text: "进度不是回答" } });
    kernel.pushItem(runId, {
      seq: 2,
      kind: "source",
      body: { thread_id: "sess-open", output: "unresolved" },
    });
    kernel.pushItem(runId, {
      seq: 3,
      kind: "result",
      body: { identity: "ambiguous", summary: "不能采用的摘要" },
    });
    await agent.poll();
    const user = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "unproven");
    assert.deepEqual(agent.snapshot().activities, [{ bubble_id: user.id, state: "working" }]);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("结果尚未确认")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("进度不是回答")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("不能采用的摘要")), false);
    kernel.pushItem(runId, { seq: 4, kind: "transcript", body: { turn: { state: "ended" }, text: "结束也不是回答" } });
    await agent.poll();
    assert.deepEqual(agent.snapshot().activities, [{ bubble_id: user.id, state: "unresolved" }]);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("结束也不是回答")), false);
    const notice = agent.snapshot().bubbles.find((bubble) => bubble.body.includes("结果尚未确认"));
    assert.match(notice.body, /原会话是 sess-open/);
    assert.match(notice.body, /不会重新执行/);
    const card = agent.snapshot().cards.find((item) => item.type === "unresolved");
    assert.equal(card.payload.thread_id, "sess-open");
    assert.equal(card.payload.output, "unresolved");
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("结果尚未确认")).length, 1);
    const starts = kernel.starts.length;
    agent.close();

    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("结果尚未确认")).length, 1);
    assert.equal(restarted.snapshot().activities[0].state, "unresolved");
    assert.equal(kernel.starts.length, starts);
    const open = restarted.snapshot().cards.find((item) => item.payload.output === "unresolved");
    await restarted.releaseUnresolved(open.id);
    assert.equal(kernel.stops.length, 1);
    assert.equal(kernel.stops[0], runId);
    assert.equal(kernel.starts.length, starts);
    assert.match(restarted.snapshot().bubbles.find((bubble) => bubble.id === `b-${runId}-unresolved`).body, /已先继续/);
    assert.equal(restarted.snapshot().cards.find((item) => item.id === open.id).payload.output, "released");
    assert.deepEqual(restarted.snapshot().activities, []);
    await restarted.postMessage("下一句", "next-turn");
    assert.equal(kernel.starts.length, starts + 1);
    assert.notEqual(kernel.starts[1].returned.run_id, runId);
    kernel.complete(kernel.starts[1].returned.run_id, "下一句的回答");
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "下一句的回答").length, 1);
    kernel.pushItem(runId, { seq: 5, kind: "result", body: { summary: "后来确认的回答" } });
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "后来确认的回答").length, 1);
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "后来确认的回答").length, 1);
    assert.equal(kernel.starts.length, starts + 1);
    restarted.close();
  });

  it("leaves an unproven run without starting it again", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("先停一下", "leave-unproven");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-leave", output: "unresolved" } });
    await agent.poll();
    const card = agent.snapshot().cards.find((item) => item.payload.output === "unresolved");
    await agent.leaveUnresolved(card.id);
    assert.equal(kernel.stops.length, 1);
    assert.equal(kernel.starts.length, 1);
    assert.match(agent.snapshot().bubbles.find((bubble) => bubble.body.includes("已退出")).body, /不会重新执行/);
    assert.match(agent.snapshot().bubbles.find((bubble) => bubble.body.includes("已退出")).body, /sess-leave/);
    await agent.poll();
    assert.equal(kernel.starts.length, 1);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("已退出")).length, 1);
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("已先继续")), false);
    assert.equal(kernel.starts.length, 1);
    restarted.close();
  });

  it("dates progress from kernel item times only", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("慢慢做", "item-time");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "transcript", created_at: "2026-12-18T01:00:00.000Z", body: { activity: "working", text: "刚刚更新" } });
    kernel.pushItem(runId, { seq: 2, kind: "transcript", created_at: "not a time", body: { activity: "working" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].updated_at, "2026-12-18T01:00:00.000Z");
    kernel.pushItem(runId, { seq: 3, kind: "transcript", created_at: "2026-12-18T00:59:00.000Z", body: { activity: "working" } });
    await agent.poll();
    assert.equal(agent.snapshot().activities[0].updated_at, "2026-12-18T01:00:00.000Z");
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().activities[0].updated_at, "2026-12-18T01:00:00.000Z");
    restarted.close();
  });

  it("waits for the kernel to confirm a stop before moving on", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("停不下来", "stop-requested");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-stop", output: "unresolved" } });
    await agent.poll();
    const card = () => agent.snapshot().cards.find((item) => item.type === "unresolved");
    kernel.leaveStopRunning = true;
    await agent.releaseUnresolved(card().id);
    assert.equal(kernel.stops.length, 1);
    assert.equal(card().payload.output, "unresolved");
    assert.equal(card().payload.requested, "released");
    assert.equal(card().payload.notice, "已请求结束，等执行器确认");
    await agent.releaseUnresolved(card().id);
    assert.equal(kernel.stops.length, 2);
    await agent.poll();
    assert.equal(card().payload.notice, "已请求结束，等执行器确认");
    kernel.runs.get(runId).status = "cancelled";
    await agent.poll();
    assert.equal(card().payload.output, "released");
    assert.equal(card().payload.notice, undefined);
    assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${runId}-unresolved`).body, /已先继续/);
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("says a stop failed and lets the user try again", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("停一下", "stop-error");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-err", output: "unresolved" } });
    await agent.poll();
    const card = () => agent.snapshot().cards.find((item) => item.type === "unresolved");
    const stopRun = kernel.stopRun.bind(kernel);
    kernel.stopRun = async () => { throw new KernelRequestError(502, "unavailable", "连接中断"); };
    await agent.leaveUnresolved(card().id);
    assert.equal(card().payload.output, "unresolved");
    assert.equal(card().payload.requested, null);
    assert.equal(card().payload.notice, "暂时没能结束这一轮，可以再试一次");
    kernel.stopRun = stopRun;
    await agent.leaveUnresolved(card().id);
    assert.equal(card().payload.output, "left");
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("closes an unproven card when the run ends on its own", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("自己结束", "closed-unproven");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-closed", output: "unresolved" } });
    await agent.poll();
    kernel.runs.get(runId).status = "failed";
    await agent.poll();
    const card = agent.snapshot().cards.find((item) => item.type === "unresolved");
    assert.equal(card.payload.output, "closed");
    const notice = agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${runId}-unresolved`);
    assert.match(notice.body, /这一轮已结束，结果没有确认/);
    assert.match(notice.body, /sess-closed/);
    assert.equal(kernel.starts.length, 1);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().cards.find((item) => item.type === "unresolved").payload.output, "closed");
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === `b-${runId}-unresolved`).length, 1);
    assert.equal(kernel.starts.length, 1);
    restarted.close();
  });

  it("leaves a preview when the source file does not fit in the row", async () => {
    const { readThreadActivityPage, fillSourceFiles } = require("../dist/kernel");
    const page = readThreadActivityPage([{
      record_class: "activity",
      native_type: "tool/call",
      body_text: "bash",
      attachments: [{ filename: "source.json", part_index: 1 }],
      event: {
        id: "evt-huge",
        ingested_at: "2026-12-18T05:20:00.000Z",
        occurred_at: "2026-12-18T05:20:00.000Z",
        attrs: {
          payload: {
            retained: false,
            reason: "truncated",
            bytes: 300000,
            preview: "abc",
            content_part: "source.json",
          },
        },
      },
    }]);
    const huge = "z".repeat((256 * 1024) + 1);
    await fillSourceFiles(page, async () => huge);
    assert.match(page.facts[0].payload, /truncated/);
    assert.match(page.facts[0].payload, /没有放进这一行/);
    assert.equal(page.facts[0].payload.includes(huge), false);
  });

  it("opens a truncated source file without turning it into an answer", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("看工具", "source-file");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-file", output: "unresolved" } });
    const output = "y".repeat(9000);
    const full = JSON.stringify({ name: "bash", output });
    kernel.pushThreadEvent("sess-file", {
      record_class: "activity",
      native_type: "tool/call",
      body_text: "bash",
      attachments: [{ filename: "source.json", media_type: "application/json", part_index: 2, byte_size: full.length }],
      event: {
        id: "evt-big",
        ingested_at: "2026-12-18T05:00:00.000Z",
        occurred_at: "2026-12-18T05:00:00.000Z",
        attrs: {
          payload: {
            retained: false,
            reason: "truncated",
            bytes: full.length,
            preview: full.slice(0, 40),
            content_part: "source.json",
          },
        },
      },
    });
    kernel.sourceFiles.set("evt-big:2", full);
    await agent.poll();
    const row = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-act-evt-big");
    assert.equal(row.kind, "activity");
    assert.equal(row.role, "system");
    assert.equal(row.body.includes(output), false);
    assert.equal(row.note, full);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "agent" && bubble.body.includes(output)), false);
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("keeps a truncated preview when the source file cannot be read", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("看工具", "source-missing");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-miss", output: "unresolved" } });
    kernel.pushThreadEvent("sess-miss", {
      record_class: "activity",
      native_type: "tool/call",
      body_text: "bash",
      attachments: [{ filename: "source.json", media_type: "application/json", part_index: 2 }],
      event: {
        id: "evt-miss",
        ingested_at: "2026-12-18T05:10:00.000Z",
        occurred_at: "2026-12-18T05:10:00.000Z",
        attrs: {
          payload: {
            retained: false,
            reason: "truncated",
            bytes: 9000,
            preview: "xxxx",
            content_part: "source.json",
          },
        },
      },
    });
    await agent.poll();
    const row = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-act-evt-miss");
    assert.equal(row.kind, "activity");
    assert.match(row.note, /truncated/);
    assert.equal(row.note.includes("完整内容"), false);
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("projects saved activity facts from the source session without answering", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("查一下", "activity-facts");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-act", output: "unresolved" } });
    kernel.pushThreadEvent("sess-act", {
      record_class: "activity",
      native_type: "tool/call",
      body_text: "Read",
      title: "不该当标题",
      event: {
        id: "evt-tool",
        ingested_at: "2026-12-18T02:01:00.000Z",
        occurred_at: "2026-12-18T02:01:00.000Z",
        attrs: { payload: { path: "a.ts" } },
      },
    });
    kernel.pushThreadEvent("sess-act", {
      record_class: "activity",
      native_type: "message/delta",
      body_text: "这不是回答",
      event: {
        id: "evt-delta",
        ingested_at: "2026-12-18T02:02:00.000Z",
        occurred_at: "2026-12-18T02:02:00.000Z",
        attrs: { payload: { text: "delta" } },
      },
    });
    kernel.pushThreadEvent("sess-act", {
      record_class: "utterance",
      title: "会话标题",
      body_text: "真正的句子",
      event: { id: "evt-msg", ingested_at: "2026-12-18T02:00:00.000Z", occurred_at: "2026-12-18T02:00:00.000Z" },
    });
    kernel.pushThreadEvent("sess-act", {
      record_class: "activity",
      event: { id: "evt-empty", ingested_at: "2026-12-18T02:03:00.000Z", occurred_at: "2026-12-18T02:03:00.000Z" },
    });
    await agent.poll();
    const rows = agent.snapshot().bubbles.filter((bubble) => bubble.kind === "activity");
    assert.deepEqual(rows.map((bubble) => bubble.body), ["tool/call · Read", "message/delta · 这不是回答"]);
    assert.equal(rows.every((bubble) => bubble.projection.association === "bound"), true);
    assert.equal(rows.every((bubble) => bubble.role === "system"), true);
    assert.equal(rows[0].note, JSON.stringify({ path: "a.ts" }));
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "agent" && bubble.body.includes("这不是回答")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("真正的句子")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("会话标题") || bubble.body.includes("不该当标题")), false);
    assert.equal(kernel.starts.length, 1);
    assert.equal(kernel.activityReads[0].after, null);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.kind === "activity").length, 2);
    assert.deepEqual(kernel.activityReads.at(-1).after, { at: "2026-12-18T02:03:00.000Z", id: "evt-empty" });
    kernel.complete(runId, "真正回答");
    await agent.poll();
    await agent.postMessage("下一句", "activity-next");
    const context = JSON.stringify(kernel.starts[1].context);
    assert.equal(context.includes("tool/call"), false);
    assert.equal(context.includes("这不是回答"), false);
    assert.equal(context.includes("真正回答"), true);
    assert.equal(kernel.starts.length, 2);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.kind === "activity").length, 2);
    assert.equal(kernel.starts.length, 2);
    kernel.activityError = new KernelRequestError(502, "unavailable", "连接中断");
    kernel.pushThreadEvent("sess-act", {
      record_class: "activity",
      native_type: "plan",
      body_text: "下一步",
      event: { id: "evt-plan", ingested_at: "2026-12-18T02:04:00.000Z", occurred_at: "2026-12-18T02:04:00.000Z" },
    });
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("下一步")), false);
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "plan · 下一步").length, 1);
    assert.equal(kernel.starts.length, 2);
    restarted.close();
  });

  it("projects thread status and rereads a cursor that never copied it", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("查一下", "status-facts");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-status", output: "unresolved" } });
    kernel.pushThreadEvent("sess-status", {
      record_class: "status",
      native_type: "turn/end",
      turn: { state: "ended", ok: true },
      event: { id: "evt-status", ingested_at: "2026-12-18T02:02:00.000Z", occurred_at: "2026-12-18T02:02:00.000Z" },
    });
    kernel.pushThreadEvent("sess-status", {
      record_class: "activity",
      native_type: "tool/call",
      body_text: "Read",
      event: { id: "evt-tool", ingested_at: "2026-12-18T02:03:00.000Z", occurred_at: "2026-12-18T02:03:00.000Z" },
    });
    await agent.poll();
    const status = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-st-evt-status");
    assert.equal(status.body, "来源会话已结束");
    assert.equal(status.projection.entry_kind, "status");
    assert.equal(status.projection.turn_state, "ended");
    assert.equal(status.projection.association, "bound");
    agent.close();

    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.prepare("DELETE FROM bubbles WHERE id = ?").run("b-st-evt-status");
    db.prepare("DELETE FROM meta WHERE key = ?").run("fact_bind:b-st-evt-status");
    db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(
      JSON.stringify({ at: "2026-12-18T02:03:00.000Z", id: "evt-tool" }),
      "source_cursor:sess-status",
    );
    db.close();

    const restarted = new PersonalAgent({ dataDir, kernel });
    const readsBefore = kernel.activityReads.length;
    await restarted.start();
    await restarted.poll();
    const restored = restarted.snapshot().bubbles.find((bubble) => bubble.id === "b-st-evt-status");
    assert.equal(restored.body, "来源会话已结束");
    assert.equal(kernel.activityReads.slice(readsBefore).some((read) => read.threadId === "sess-status" && read.after === null), true);
    restarted.close();
  });

  it("attributes source facts only when the event copies a known request id", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("第一件", "attr-a");
    const first = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "attr-a");
    const requestA = JSON.parse(first.start_request).clientRequestId;
    const runA = kernel.starts[0].returned.run_id;
    kernel.pushItem(runA, { seq: 1, kind: "source", body: { thread_id: "sess-shared", output: "unresolved" } });
    kernel.complete(runA, "");
    await agent.poll();
    await agent.postMessage("第二件", "attr-b");
    const second = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "attr-b");
    const requestB = JSON.parse(second.start_request).clientRequestId;
    const runB = kernel.starts[1].returned.run_id;
    kernel.pushItem(runB, { seq: 1, kind: "source", body: { thread_id: "sess-shared", output: "unresolved" } });
    kernel.pushThreadEvent("sess-shared", {
      record_class: "activity",
      native_type: "tool/call",
      body_text: "Read",
      surface: { request_id: requestA },
      event: { id: "evt-own", ingested_at: "2026-12-18T03:01:00.000Z", occurred_at: "2026-12-18T03:01:00.000Z" },
    });
    kernel.pushThreadEvent("sess-shared", {
      record_class: "activity",
      native_type: "tool/call",
      body_text: "Write",
      surface: { request_id: "outside-client" },
      event: { id: "evt-out", ingested_at: "2026-12-18T03:02:00.000Z", occurred_at: "2026-12-18T03:02:00.000Z" },
    });
    kernel.pushThreadEvent("sess-shared", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      body_text: "TASK 再跑一次\n去做",
      title: "不该当标题",
      surface: { request_id: requestB },
      event: { id: "evt-owned-msg", ingested_at: "2026-12-18T03:03:00.000Z", occurred_at: "2026-12-18T03:03:00.000Z" },
    });
    kernel.pushThreadEvent("sess-shared", {
      record_class: "utterance",
      purpose: "message",
      kind: "user",
      direction: "outbound",
      body_text: "第一件",
      surface: { request_id: requestA },
      event: { id: "evt-echo", ingested_at: "2026-12-18T03:03:30.000Z", occurred_at: "2026-12-18T03:03:30.000Z" },
    });
    kernel.pushThreadEvent("sess-shared", {
      record_class: "utterance",
      purpose: "message",
      body_text: "别人的句子",
      event: { id: "evt-other-msg", ingested_at: "2026-12-18T03:04:00.000Z", occurred_at: "2026-12-18T03:04:00.000Z" },
    });
    await agent.poll();
    const snapshot = agent.snapshot();
    assert.equal(snapshot.bubbles.filter((bubble) => bubble.body === "tool/call · Read").length, 1);
    assert.equal(snapshot.bubbles.filter((bubble) => bubble.body === "tool/call · Write").length, 1);
    const owned = snapshot.bubbles.find((bubble) => bubble.id === "b-src-evt-owned-msg");
    assert.equal(owned.role, "agent");
    assert.equal(owned.kind, "text");
    assert.equal(owned.body, "TASK 再跑一次\n去做");
    assert.equal(snapshot.tasks.length, 0);
    const other = snapshot.bubbles.find((bubble) => bubble.id === "b-src-evt-other-msg");
    assert.equal(other.kind, "source");
    assert.equal(other.note, "来源会话，未归属到某一轮");
    assert.equal(other.body, "别人的句子");
    assert.equal(snapshot.bubbles.some((bubble) => bubble.id === "b-src-evt-echo"), false);
    assert.equal(snapshot.bubbles.filter((bubble) => bubble.body === "第一件" && bubble.role !== "user").length, 0);
    const order = snapshot.bubbles.map((bubble) => bubble.id);
    assert.ok(order.indexOf(first.id) < order.indexOf("b-act-evt-own"));
    assert.ok(order.indexOf("b-act-evt-own") < order.indexOf(second.id));
    const outside = snapshot.bubbles.find((bubble) => bubble.id === "b-act-evt-out");
    assert.equal(outside.projection.association, "bound");
    assert.equal(outside.projection.source_thread_id, "sess-shared");
    assert.equal(outside.projection.entry_kind, "activity");
    assert.equal(outside.created_at.startsWith(second.created_at), true);
    assert.equal(other.projection.association, "unbound");
    assert.equal(other.projection.delivery, "unverified");
    assert.equal(owned.projection.association, "bound");
    assert.equal(owned.projection.entry_kind, "message");
    assert.equal(snapshot.bubbles.some((bubble) => bubble.body.includes("不该当标题")), false);
    assert.equal(snapshot.bubbles.find((bubble) => bubble.id === second.id).turn_state, "running");
    assert.equal(snapshot.cards.some((card) => card.payload.output === "unresolved"), true);
    assert.equal(snapshot.sessions.some((item) => item.bubble_id === first.id && item.thread_id === "sess-shared"), true);
    assert.equal(snapshot.sessions.some((item) => item.bubble_id === "b-act-evt-out" && item.thread_id === "sess-shared"), true);
    assert.equal(snapshot.sessions.some((item) => item.bubble_id === "b-src-evt-other-msg" && item.thread_id === "sess-shared"), true);
    assert.equal(kernel.starts.length, 2);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-owned-msg").length, 1);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === "b-act-evt-out").length, 1);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "tool/call · Read").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "tool/call · Write").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.kind === "source" && bubble.body === "别人的句子").length, 1);
    assert.equal(kernel.starts.length, 2);
    restarted.close();
  });

  it("shows a message that copies the run request id without finishing", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("查一下", "verified-message");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-vis", output: "unresolved", claimed_status: "completed", request_id: "prompt-a" },
    });
    kernel.pushThreadEvent("sess-vis", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      request_id: "prompt-a",
      body_text: "已经核对过的回答",
      event: { id: "evt-answer", ingested_at: "2026-12-18T03:10:00.000Z", occurred_at: "2026-12-18T03:10:00.000Z" },
    });
    kernel.pushThreadEvent("sess-vis", {
      record_class: "utterance",
      purpose: "message",
      kind: "user",
      direction: "outbound",
      request_id: "prompt-a",
      body_text: "查一下",
      event: { id: "evt-echo", ingested_at: "2026-12-18T03:10:30.000Z", occurred_at: "2026-12-18T03:10:30.000Z" },
    });
    kernel.pushThreadEvent("sess-vis", {
      record_class: "utterance",
      purpose: "message",
      request_id: "prompt-b",
      body_text: "别人的回答",
      event: { id: "evt-other", ingested_at: "2026-12-18T03:11:00.000Z", occurred_at: "2026-12-18T03:11:00.000Z" },
    });
    await agent.poll();
    const snapshot = agent.snapshot();
    const answer = snapshot.bubbles.find((bubble) => bubble.id === "b-src-evt-answer");
    assert.equal(answer.role, "agent");
    assert.equal(answer.kind, "text");
    assert.equal(answer.body, "已经核对过的回答");
    const other = snapshot.bubbles.find((bubble) => bubble.id === "b-src-evt-other");
    assert.equal(other.kind, "source");
    assert.equal(other.body, "别人的回答");
    assert.equal(snapshot.bubbles.find((bubble) => bubble.client_id === "verified-message").turn_state, "running");
    assert.equal(snapshot.bubbles.some((bubble) => bubble.body.includes("已经核对过的回答") && bubble.id !== "b-src-evt-answer"), false);
    assert.equal(snapshot.bubbles.some((bubble) => bubble.id === "b-src-evt-echo"), false);
    assert.equal(snapshot.bubbles.filter((bubble) => bubble.body === "查一下" && bubble.role !== "user").length, 0);
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("attaches a source message once a later run item copies its request id", async () => {
    const { agent, kernel } = await openAgent();
    await agent.postMessage("查一下", "late-bind");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, { seq: 1, kind: "source", body: { thread_id: "sess-late", output: "unresolved" } });
    kernel.pushThreadEvent("sess-late", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      request_id: "prompt-late",
      body_text: "稍后对上的回答",
      event: { id: "evt-late", ingested_at: "2026-12-18T03:20:00.000Z", occurred_at: "2026-12-18T03:20:00.000Z" },
    });
    kernel.pushThreadEvent("sess-late", {
      record_class: "utterance",
      purpose: "message",
      request_id: "prompt-late",
      body_text: "没有说话人的句子",
      event: { id: "evt-unsigned", ingested_at: "2026-12-18T03:20:30.000Z", occurred_at: "2026-12-18T03:20:30.000Z" },
    });
    await agent.poll();
    const first = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-late");
    assert.equal(first.kind, "source");
    assert.equal(first.note, "来源会话，未归属到某一轮");
    kernel.pushItem(runId, {
      seq: 2,
      kind: "source",
      body: { thread_id: "sess-late", output: "unresolved", request_id: "prompt-late" },
    });
    await agent.poll();
    const attached = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-late");
    assert.equal(attached.kind, "text");
    assert.equal(attached.role, "agent");
    assert.equal(attached.note, null);
    assert.equal(attached.body, "稍后对上的回答");
    const unsigned = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-unsigned");
    assert.equal(unsigned.kind, "source");
    assert.equal(unsigned.note, "来源会话，未归属到某一轮");
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "late-bind").turn_state, "running");
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("reconciles one answer from a result link in either order and leaves an identical line alone", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("第一件", "link-a");
    const first = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "link-a");
    const runA = kernel.starts[0].returned.run_id;
    kernel.pushItem(runA, { seq: 1, kind: "source", body: { thread_id: "sess-link", output: "unresolved" } });
    kernel.complete(runA, "");
    await agent.poll();
    await agent.postMessage("第二件", "link-b");
    const second = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "link-b");
    const runB = kernel.starts[1].returned.run_id;
    kernel.pushItem(runB, { seq: 1, kind: "source", body: { thread_id: "sess-link", output: "unresolved" } });
    kernel.pushThreadEvent("sess-link", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      body_text: "同一句",
      event: { id: "evt-linked", ingested_at: "2026-12-18T03:30:00.000Z", occurred_at: "2026-12-18T03:30:00.000Z" },
    });
    kernel.pushThreadEvent("sess-link", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      body_text: "同一句",
      event: { id: "evt-same-text", ingested_at: "2026-12-18T03:31:00.000Z", occurred_at: "2026-12-18T03:31:00.000Z" },
    });
    await agent.poll();
    const loose = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-linked");
    assert.equal(loose.kind, "source");
    assert.equal(loose.projection.association, "unbound");
    assert.equal(loose.created_at.startsWith(first.created_at), false);
    assert.equal(loose.created_at.startsWith(second.created_at), false);
    kernel.runs.get(runA).summary = "";
    kernel.pushItem(runA, {
      seq: 2,
      kind: "result",
      body: { summary: "同一句", evidence_event_ids: ["evt-linked", "evt-linked"] },
    });
    await agent.poll();
    const shown = agent.snapshot().bubbles.filter((bubble) => bubble.body === "同一句");
    assert.equal(shown.length, 2);
    const answer = shown.find((bubble) => bubble.id === "b-src-evt-linked");
    const twin = shown.find((bubble) => bubble.id === "b-src-evt-same-text");
    assert.equal(answer.kind, "text");
    assert.equal(answer.role, "agent");
    assert.equal(answer.projection.association, "bound");
    assert.equal(answer.projection.delivery, "shown");
    assert.equal(answer.created_at.startsWith(first.created_at), true);
    assert.equal(answer.created_at.startsWith(second.created_at), false);
    assert.equal(twin.kind, "source");
    assert.equal(twin.projection.association, "unbound");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${runA}-0`), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    assert.equal(kernel.starts.length, 2);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "同一句").length, 2);
    agent.close();

    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-linked" && bubble.kind === "text").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-same-text" && bubble.kind === "source").length, 1);
    assert.equal(kernel.starts.length, 2);
    restarted.close();

    const { agent: later, kernel: laterKernel } = await openAgent();
    await later.postMessage("先出结果", "link-first");
    const user = later.snapshot().bubbles.find((bubble) => bubble.client_id === "link-first");
    const run = laterKernel.starts[0].returned.run_id;
    laterKernel.pushItem(run, { seq: 1, kind: "source", body: { thread_id: "sess-first", output: "unresolved" } });
    laterKernel.pushItem(run, {
      seq: 2,
      kind: "result",
      body: { summary: "先到的回答", evidence_event_ids: ["evt-early"] },
    });
    laterKernel.complete(run, "");
    await later.poll();
    laterKernel.runs.get(run).summary = "";
    await later.poll();
    const early = later.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-early");
    assert.equal(early.kind, "text");
    assert.equal(early.body, "先到的回答");
    assert.equal(early.created_at.startsWith(user.created_at), true);
    laterKernel.pushThreadEvent("sess-first", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      body_text: "先到的回答",
      event: { id: "evt-early", ingested_at: "2026-12-18T03:40:00.000Z", occurred_at: "2026-12-18T03:40:00.000Z" },
    });
    await later.poll();
    assert.equal(later.snapshot().bubbles.filter((bubble) => bubble.body === "先到的回答").length, 1);
    assert.equal(later.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    assert.equal(laterKernel.starts.length, 1);
    later.close();
  });

  it("keeps two cited answers pending without final proof", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("查资料", "two-answers");
    const user = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "two-answers");
    const runId = kernel.starts[0].returned.run_id;
    kernel.pushItem(runId, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-two", output: "unresolved", request_id: "prompt-two" },
    });
    kernel.complete(runId, "");
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${runId}-empty`), true);
    kernel.pushItem(runId, { seq: 2, kind: "result", body: { evidence_event_ids: ["evt-e1"] } });
    kernel.pushItem(runId, { seq: 3, kind: "result", body: { evidence_event_ids: ["evt-e2"] } });
    kernel.pushThreadEvent("sess-two", assistantLine("evt-e1", "正在查资料", "prompt-two", "2026-12-18T03:50:00.000Z"));
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "正在查资料").length, 1);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${runId}-empty`), true);
    kernel.pushThreadEvent("sess-two", assistantLine("evt-e2", "完整回答", "prompt-two", "2026-12-18T03:51:00.000Z"));
    kernel.pushThreadEvent("sess-two", assistantLine("evt-e1", "正在查资料", "prompt-two", "2026-12-18T03:52:00.000Z"));
    await agent.poll();
    const progress = agent.snapshot().bubbles.filter((bubble) => bubble.body === "正在查资料");
    const full = agent.snapshot().bubbles.filter((bubble) => bubble.body === "完整回答");
    assert.equal(progress.length, 1);
    assert.equal(full.length, 1);
    assert.equal(progress[0].id, "b-src-evt-e1");
    assert.equal(full[0].id, "b-src-evt-e2");
    assert.equal(progress[0].kind, "text");
    assert.equal(full[0].role, "agent");
    assert.equal(progress[0].created_at.startsWith(user.created_at), true);
    assert.match(agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${runId}-empty`).body, /最终结果仍未确认/);
    kernel.pushThreadEvent("sess-two", assistantLine("evt-e1", "正在查资料（修订）", "prompt-two", "2026-12-18T03:53:00.000Z"));
    kernel.pushThreadEvent("sess-two", assistantLine("evt-copy", "完整回答", "prompt-two", "2026-12-18T03:54:00.000Z"));
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-e1" && bubble.body === "正在查资料（修订）").length, 1);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "完整回答").length, 2);
    assert.equal(kernel.starts.length, 1);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-e1").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-e2").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-copy").length, 1);
    assert.equal(kernel.starts.length, 1);
    restarted.close();

    const { agent: later, kernel: laterKernel } = await openAgent();
    await later.postMessage("先出引用", "two-first");
    const run = laterKernel.starts[0].returned.run_id;
    laterKernel.pushItem(run, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-order", output: "unresolved", request_id: "prompt-order" },
    });
    laterKernel.complete(run, "");
    await later.poll();
    laterKernel.pushItem(run, { seq: 2, kind: "result", body: { evidence_event_ids: ["evt-order-a"] } });
    laterKernel.pushItem(run, { seq: 3, kind: "result", body: { evidence_event_ids: ["evt-order-b"] } });
    await later.poll();
    assert.equal(later.snapshot().bubbles.some((bubble) => bubble.id === `b-${run}-empty`), true);
    laterKernel.pushThreadEvent("sess-order", assistantLine("evt-order-b", "完整回答", "prompt-order", "2026-12-18T03:56:00.000Z"));
    laterKernel.pushThreadEvent("sess-order", assistantLine("evt-order-a", "正在查资料", "prompt-order", "2026-12-18T03:55:00.000Z"));
    await later.poll();
    assert.equal(later.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-order-a" && bubble.body === "正在查资料").length, 1);
    assert.equal(later.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-order-b" && bubble.body === "完整回答").length, 1);
    assert.match(later.snapshot().bubbles.find((bubble) => bubble.id === `b-${run}-empty`).body, /最终结果仍未确认/);
    assert.equal(laterKernel.starts.length, 1);
    later.close();
  });

  it("keeps each shared request inside the session that received it", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("第一轮", "scope-a");
      const first = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "scope-a");
      const runA = kernel.starts[0].returned.run_id;
      kernel.pushItem(runA, {
        seq: 1,
        kind: "source",
        body: { thread_id: "sess-a", output: "unresolved", request_id: "req-shared" },
      });
      await agent.poll();
      kernel.complete(runA, "");
      await agent.poll();
      await agent.postMessage("第二轮", "scope-b");
      const second = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "scope-b");
      const runB = kernel.starts[1].returned.run_id;
      kernel.pushItem(runB, {
        seq: 1,
        kind: "source",
        body: { thread_id: "sess-b", output: "unresolved", request_id: "req-shared" },
      });
      await agent.poll();
      kernel.pushItem(runA, { seq: 2, kind: "result", body: { evidence_event_ids: ["evt-a"] } });
      kernel.pushThreadEvent("sess-a", assistantLine("evt-a", "给第一轮", "req-shared", "2026-12-18T04:10:00.000Z"));
      kernel.pushThreadEvent("sess-b", assistantLine("evt-b", "不该贴过来", "req-shared", "2026-12-18T04:11:00.000Z"));
      await agent.poll();
      const answer = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-a");
      const other = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-b");
      assert.equal(answer.kind, "text");
      assert.equal(answer.role, "agent");
      assert.equal(answer.body, "给第一轮");
      assert.equal(answer.created_at.startsWith(first.created_at), true);
      assert.equal(answer.created_at.startsWith(second.created_at), false);
      assert.equal(other.kind, "text");
      assert.equal(other.role, "agent");
      assert.equal(other.body, "不该贴过来");
      assert.equal(other.created_at.startsWith(second.created_at), true);
      assert.equal(other.created_at.startsWith(first.created_at), false);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "scope-a").body, "第一轮");
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "scope-b").body, "第二轮");
      assert.equal(kernel.starts.length, 2);
    } finally {
      agent.close();
    }
  });

  it("keeps an unresolved empty result until the kernel names a session", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("帮我看看", "source-result");
      const runId = kernel.starts[0].returned.run_id;
      kernel.complete(runId, "");
      await agent.poll();
      assert.match(agent.snapshot().bubbles.find((bubble) => bubble.body.includes("没有收到可显示的结果")).body, new RegExp(runId));
      kernel.runs.get(runId).source_thread_id = "sess-1";
      await agent.poll();
      const notice = agent.snapshot().bubbles.find((bubble) => bubble.body.includes("没有收到可显示的结果"));
      assert.match(notice.body, /原会话是 sess-1/);
      assert.match(notice.body, /不会重新执行/);
      const card = agent.snapshot().cards.find((item) => item.type === "session");
      assert.equal(card.payload.thread_id, "sess-1");
      assert.equal(kernel.starts.length, 1);
    } finally { agent.close(); }
  });

  it("does not start a new run when a finished task is opened again", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("汇总一下", "sched");
    kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "汇总发票", "instruction": "读报销"});
    await agent.poll();
    kernel.complete(kernel.starts[0].returned.run_id, "我去汇总");
    await agent.poll();
    kernel.complete(kernel.starts[1].returned.run_id, "合计 200");
    await agent.poll();
    const starts = kernel.starts.length;
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(kernel.starts.length, starts);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("合计 200")).length, 1);
    restarted.close();
  });

  it("shows executor progress on the task and leaves the chat bubble alone", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "汇总发票", "instruction": "读报销会话"});
      await agent.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "我去汇总");
      await agent.poll();
      const taskRun = kernel.starts[1].returned.run_id;
      kernel.pushItem(taskRun, { seq: 1, kind: "transcript", body: { text: "正在读报销" } });
      await agent.poll();
      assert.equal(agent.snapshot().tasks[0].status_line, "正在读报销");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "正在读报销"), false);
      const before = kernel.itemReads.length;
      await agent.poll();
      const taskRead = kernel.itemReads.slice(before).filter((read) => read.runId === taskRun);
      assert.equal(taskRead.length, 1);
      assert.equal(taskRead[0].after, 1);
    } finally {
      agent.close();
    }
  });

  it("keeps chatting while a background task is still running", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "汇总发票", "instruction": "读报销会话"});
      await agent.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "我去汇总");
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].chainId.startsWith("task-"), true);
      assert.notEqual(kernel.starts[1].chainId, kernel.starts[0].chainId);
      await agent.postMessage("另外问一句", "aside");
      assert.equal(kernel.starts.length, 3);
      assert.equal(kernel.runs.get(kernel.starts[1].returned.run_id).status, "running");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "另外问一句"), true);
      kernel.complete(kernel.starts[1].returned.run_id, "合计 200");
      await agent.poll();
      const answer = agent.snapshot().bubbles.find((bubble) => bubble.body.includes("合计 200"));
      assert.equal(answer.body, "合计 200\n\n关于「汇总一下」");
      assert.equal(answer.task_id, agent.snapshot().tasks[0].id);
    } finally {
      agent.close();
    }
  });

  it("ends a task wait on a late quiet result without hiding another answer", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("汇总一下", "late-quiet");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "发票", "instruction": "读报销"});
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "订房", "instruction": "选酒店"});
      await current.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "我去汇总");
      await current.poll();
      const tasks = kernel.starts.filter((start) => start.chainId.startsWith("task-"));
      const invoice = tasks[0].returned.run_id;
      const room = tasks[1].returned.run_id;
      kernel.complete(invoice, "");
      kernel.complete(room, "合计 200");
      await current.poll();
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "正在同步结果");
      const starts = kernel.starts.length;
      kernel.pushItem(invoice, { seq: 1, kind: "result", body: { summary: "QUIET" } });
      kernel.pushItem(room, { seq: 1, kind: "result", body: { summary: "QUIET" } });
      await current.poll();
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "无新内容");
      const kept = current.snapshot().bubbles.filter((bubble) => bubble.body.includes("合计 200"));
      assert.equal(kept.length, 1);
      assert.equal(kept[0].body, "合计 200\n\n关于「汇总一下」");
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body === "QUIET"), false);
      kernel.pushItem(invoice, { seq: 2, kind: "result", body: { summary: "QUIET" } });
      await current.poll();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.body.includes("合计 200")).length, 1);
      assert.equal(kernel.starts.length, starts);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "无新内容");
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.body.includes("合计 200")).length, 1);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("restores the task after quiet when a cited answer arrives", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("汇总一下", "quiet-then-answer");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "发票", "instruction": "读报销"});
      await current.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "我去汇总");
      await current.poll();
      const invoice = kernel.starts.find((start) => start.chainId.startsWith("task-")).returned.run_id;
      kernel.complete(invoice, "");
      await current.poll();
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "正在同步结果");
      const starts = kernel.starts.length;
      kernel.pushItem(invoice, { seq: 1, kind: "result", body: { summary: "QUIET" } });
      await current.poll();
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "无新内容");
      kernel.pushItem(invoice, {
        seq: 2,
        kind: "result",
        body: { summary: "合计 200", evidence_event_ids: ["inv"] },
      });
      await current.poll();
      const shown = current.snapshot().bubbles.filter((bubble) => bubble.body.includes("合计 200"));
      assert.equal(shown.length, 1);
      assert.equal(shown[0].body, "合计 200\n\n关于「汇总一下」");
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "已完成");
      kernel.pushItem(invoice, { seq: 3, kind: "result", body: { summary: "QUIET" } });
      await current.poll();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.body.includes("合计 200")).length, 1);
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "已完成");
      kernel.pushItem(invoice, {
        seq: 4,
        kind: "result",
        body: { summary: "QUIET", evidence_event_ids: ["inv"], revision: 1 },
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("合计 200")), false);
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "无新内容");
      assert.equal(kernel.starts.length, starts);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.equal(current.snapshot().tasks.find((task) => task.title === "发票").status_line, "无新内容");
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("合计 200")), false);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("recovers a late background answer without starting another run", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("汇总一下", "late-task");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "发票", "instruction": "读报销"});
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "订房", "instruction": "选酒店"});
      await current.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "我去汇总");
      await current.poll();
      const tasks = kernel.starts.filter((start) => start.chainId.startsWith("task-"));
      assert.equal(tasks.length, 2);
      const invoice = tasks[0].returned.run_id;
      const room = tasks[1].returned.run_id;
      kernel.complete(invoice, "");
      kernel.complete(room, "QUIET");
      await current.poll();
      await current.postMessage("另外问一句", "aside");
      const invoiceTask = current.snapshot().tasks.find((task) => task.title === "发票");
      const roomTask = current.snapshot().tasks.find((task) => task.title === "订房");
      assert.equal(invoiceTask.status, "done");
      assert.equal(invoiceTask.status_line, "正在同步结果");
      assert.equal(roomTask.status_line, "无新内容");
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body === "另外问一句"), true);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("合计")), false);
      kernel.holdMoves = true;
      const starts = kernel.starts.length;
      current.close();
      kernel.pushItem(invoice, {
        seq: 1,
        kind: "result",
        body: { summary: "合计 200", evidence_event_ids: ["inv"] },
      });
      kernel.pushItem(invoice, {
        seq: 2,
        kind: "result",
        body: { summary: "合计 200", evidence_event_ids: ["inv"] },
      });
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      const answers = current.snapshot().bubbles.filter((bubble) => bubble.body.includes("合计 200"));
      assert.equal(answers.length, 1);
      assert.equal(answers[0].body, "合计 200\n\n关于「汇总一下」");
      assert.equal(answers[0].task_id, invoiceTask.id);
      assert.equal(current.snapshot().tasks.find((task) => task.id === invoiceTask.id).status_line, "已完成");
      assert.equal(current.snapshot().tasks.find((task) => task.id === roomTask.id).status_line, "无新内容");
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("大床")), false);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body === "另外问一句"), true);
      kernel.pushItem(invoice, {
        seq: 3,
        kind: "result",
        body: { summary: "合计 200", evidence_event_ids: ["inv"] },
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.body.includes("合计 200")).length, 1);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("keeps a task result with its request", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("汇总发票", "invoice");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "发票", "instruction": "读报销"});
      await current.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "我去汇总发票");
      await current.poll();
      await current.postMessage("订房", "room");
      kernel.pending(kernel.starts.at(-1).returned.run_id, "start_task", {"title": "订房", "instruction": "选酒店"});
      await current.poll();
      kernel.complete(kernel.starts.find((item) => item.task.includes("订房") && !item.chainId.startsWith("task-")).returned.run_id, "我去订房");
      await current.poll();
      await current.postMessage("另外问一句", "aside");
      const invoice = kernel.starts.filter((start) => start.chainId.startsWith("task-"))[0].returned.run_id;
      const room = kernel.starts.filter((start) => start.chainId.startsWith("task-"))[1].returned.run_id;
      kernel.complete(invoice, "");
      kernel.complete(room, "");
      kernel.pushItem(invoice, {
        seq: 1,
        kind: "result",
        body: { summary: "合计 200\n明细", evidence_event_ids: ["inv"], revision: 1 },
      });
      kernel.pushItem(invoice, {
        seq: 2,
        kind: "result",
        body: { summary: "合计 300\n新明细", evidence_event_ids: ["inv"], revision: 2 },
      });
      kernel.pushItem(room, {
        seq: 1,
        kind: "result",
        body: { summary: "大床", evidence_event_ids: ["room"] },
      });
      await current.poll();
      const invoiceTask = current.snapshot().tasks.find((task) => task.title === "发票").id;
      const roomTask = current.snapshot().tasks.find((task) => task.title === "订房").id;
      const owned = (taskId) => current.snapshot().bubbles.filter((bubble) => bubble.task_id === taskId);
      assert.deepEqual(owned(invoiceTask).map((bubble) => bubble.body), [
        "合计 300\n新明细\n\n关于「汇总发票」",
      ]);
      assert.deepEqual(owned(roomTask).map((bubble) => bubble.body), ["大床\n\n关于「订房」"]);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("合计 200")), false);
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      const restored = current.snapshot().bubbles.filter((bubble) => bubble.task_id === invoiceTask);
      assert.deepEqual(restored.map((bubble) => bubble.body), [
        "合计 300\n新明细\n\n关于「汇总发票」",
      ]);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.task_id === roomTask && bubble.body.startsWith("大床")), true);
    } finally {
      current.close();
    }
  });

  it("does not treat a setup reply as a delivered report", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("每天调研", "setup-only");
      kernel.complete(kernel.starts[0].returned.run_id, "已设置每日调研");
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "已设置每日调研"), true);
      assert.deepEqual(agent.snapshot().deliveries, []);
      assert.equal(kernel.starts.length, 1);
    } finally {
      agent.close();
    }
  });

  it("catches a scheduled delivery after the app was closed and keeps a repeated one once", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("每天调研", "sched-dest");
      kernel.complete(kernel.starts[0].returned.run_id, "已设置每日调研");
      await current.poll();
      const destination = current.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
      const starts = kernel.starts.length;
      current.close();
      kernel.pushDelivery({
        key: "daily/1",
        schedule_id: "daily",
        run_id: "run-daily-1",
        destination_id: destination,
        body: "今日结论",
        disposition: "notify",
      });
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      const shown = current.snapshot().bubbles.filter((bubble) => bubble.id === "b-del-daily/1");
      assert.deepEqual(shown.map((bubble) => bubble.body), ["今日结论\n\n关于「每天调研」"]);
      assert.equal(current.snapshot().deliveries.length, 1);
      assert.equal(current.snapshot().deliveries[0].shown, 1);
      assert.equal(current.snapshot().deliveries[0].run_id, "run-daily-1");
      assert.equal(kernel.starts.length, starts);
      kernel.pushDelivery({
        key: "daily/1",
        schedule_id: "daily",
        run_id: "run-daily-1",
        destination_id: destination,
        body: "今日结论",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.id === "b-del-daily/1").length, 1);
      assert.equal(current.snapshot().deliveries.length, 1);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("stays quiet when a scheduled run has nothing new", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("每天调研", "sched-quiet");
      const destination = agent.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
      kernel.pushDelivery({
        key: "daily/quiet",
        schedule_id: "daily",
        run_id: "run-daily-quiet",
        destination_id: destination,
        body: "   ",
        disposition: "notify",
      });
      await agent.poll();
      assert.equal(agent.snapshot().deliveries[0].disposition, "quiet");
      assert.equal(agent.snapshot().deliveries[0].shown, 0);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id.startsWith("b-del-")), false);
      assert.equal(kernel.starts.length, 1);
    } finally {
      agent.close();
    }
  });

  it("keeps an unresolved delivery out of this chat until its conversation is known", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("每天调研", "dest-wait");
      const runId = kernel.starts[0].returned.run_id;
      kernel.complete(runId, "");
      await current.poll();
      const starts = kernel.starts.length;
      kernel.pushDelivery({
        key: "daily/missing",
        schedule_id: "daily",
        run_id: "run-daily-missing",
        destination_id: "not-in-this-chat",
        body: "日报",
        disposition: "notify",
      });
      kernel.pushDelivery({
        key: "daily/foreign",
        schedule_id: "daily",
        run_id: "run-daily-foreign",
        destination_id: "sess-foreign",
        body: "别的会话",
        disposition: "notify",
      });
      kernel.pushDelivery({
        key: "daily/stop",
        schedule_id: "daily",
        run_id: "run-daily-stop",
        destination_id: "sess-daily",
        body: "不该提醒",
        disposition: "cancelled",
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("日报")), false);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("别的会话")), false);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("不该提醒")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/missing").shown, 0);
      kernel.pushDelivery({
        key: "daily/missing",
        schedule_id: "daily",
        run_id: "run-daily-missing",
        destination_id: "not-in-this-chat",
        body: "日报",
        disposition: "cancelled",
      });
      kernel.pushDelivery({
        key: "daily/wait",
        schedule_id: "daily",
        run_id: "run-daily-wait",
        destination_id: "sess-daily",
        body: "今日结论",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/missing").disposition, "cancelled");
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/wait").shown, 0);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("今日结论")), false);
      current.close();
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(join(dataDir, "agent.db"));
      db.prepare("UPDATE runs SET source_thread_id = ? WHERE run_id = ?").run("sess-daily", runId);
      db.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      const shown = current.snapshot().bubbles.filter((bubble) => bubble.body.includes("今日结论"));
      assert.equal(shown.length, 1);
      assert.equal(shown[0].body, "今日结论\n\n关于「每天调研」");
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/wait").shown, 1);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/missing").shown, 0);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/stop").shown, 0);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("别的会话")), false);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("不该提醒")), false);
      kernel.pushDelivery({
        key: "daily/wait",
        schedule_id: "daily",
        run_id: "run-daily-wait",
        destination_id: "sess-daily",
        body: "今日结论",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.body.includes("今日结论")).length, 1);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("does not show a cancelled delivery that is already readable", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("每天调研", "cancel-race");
      const runId = kernel.starts[0].returned.run_id;
      kernel.complete(runId, "已设置每日调研");
      await current.poll();
      const destination = current.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
      const starts = kernel.starts.length;
      kernel.pushDelivery({
        key: "daily/same",
        schedule_id: "daily",
        run_id: "run-daily-same",
        destination_id: destination,
        body: "同页日报",
        disposition: "notify",
      });
      kernel.pushDelivery({
        key: "daily/same",
        schedule_id: "daily",
        run_id: "run-daily-same",
        destination_id: destination,
        body: "同页日报",
        disposition: "cancelled",
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("同页日报")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/same").disposition, "cancelled");
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/same").shown, 0);
      kernel.deliveryPage = 1;
      kernel.pushDelivery({
        key: "daily/page",
        schedule_id: "daily",
        run_id: "run-daily-page",
        destination_id: destination,
        body: "跨页日报",
        disposition: "notify",
      });
      kernel.pushDelivery({
        key: "daily/page",
        schedule_id: "daily",
        run_id: "run-daily-page",
        destination_id: destination,
        body: "跨页日报",
        disposition: "cancelled",
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("跨页日报")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/page").shown, 0);
      kernel.pushDelivery({
        key: "daily/page",
        schedule_id: "daily",
        run_id: "run-daily-page",
        destination_id: destination,
        body: "跨页日报",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("跨页日报")), false);
      kernel.deliveryPage = undefined;
      kernel.pushDelivery({
        key: "daily/later",
        schedule_id: "daily",
        run_id: "run-daily-later",
        destination_id: "sess-later",
        body: "后取消",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/later").shown, 0);
      current.close();
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(join(dataDir, "agent.db"));
      db.prepare("UPDATE runs SET source_thread_id = ? WHERE run_id = ?").run("sess-later", runId);
      db.close();
      kernel.pushDelivery({
        key: "daily/later",
        schedule_id: "daily",
        run_id: "run-daily-later",
        destination_id: "sess-later",
        body: "后取消",
        disposition: "cancelled",
      });
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("后取消")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/later").disposition, "cancelled");
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/later").shown, 0);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("omits the request when a shared thread has more than one", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("先汇总发票", "shared-1");
      const first = kernel.starts[0].returned.run_id;
      kernel.runs.get(first).source_thread_id = "sess-shared";
      kernel.complete(first, "发票好了");
      await current.poll();
      await current.postMessage("每天调研", "shared-2");
      const second = kernel.starts[1].returned.run_id;
      kernel.runs.get(second).source_thread_id = "sess-shared";
      kernel.complete(second, "已设置每日调研");
      await current.poll();
      const origin = current.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
      const starts = kernel.starts.length;
      kernel.pushDelivery({
        key: "daily/1",
        schedule_id: "daily",
        run_id: "run-daily-shared",
        destination_id: origin,
        body: "今日调研",
        disposition: "notify",
      });
      kernel.pushDelivery({
        key: "weekly/1",
        schedule_id: "weekly",
        run_id: "run-weekly-shared",
        destination_id: "sess-shared",
        body: "本周",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(
        current.snapshot().bubbles.find((bubble) => bubble.id === "b-del-daily/1").body,
        "今日调研\n\n关于「每天调研」",
      );
      assert.equal(current.snapshot().bubbles.find((bubble) => bubble.id === "b-del-weekly/1").body, "本周");
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("先汇总发票")), true);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("关于「先汇总发票」")), false);
      kernel.pushDelivery({
        key: "daily/2",
        schedule_id: "daily",
        run_id: "run-daily-shared-2",
        destination_id: "sess-shared",
        body: "明日",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(
        current.snapshot().bubbles.find((bubble) => bubble.id === "b-del-daily/2").body,
        "明日\n\n关于「每天调研」",
      );
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.id === "b-del-weekly/1").length, 1);
      assert.equal(current.snapshot().bubbles.find((bubble) => bubble.id === "b-del-weekly/1").body, "本周");
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.id === "b-del-daily/2").length, 1);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("keeps the current task running while an older round is reread", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("订房", "room-live");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "订房", "instruction": "选酒店"});
      await current.poll();
      const first = kernel.starts.find((item) => item.task.includes("选酒店"));
      kernel.pending(first.returned.run_id, "ask_user", {"questions": [{"prompt": "选房型？", "options": ["大床", "双床"]}]});
      await current.poll();
      const card = current.snapshot().cards.find((item) => item.type === "question");
      await current.answer(card.id, [{ id: "q1", selected: ["大床"] }]);
      const room = () => current.snapshot().tasks.find((task) => task.title === "订房");
      const second = first.returned.run_id;
      assert.equal(room().status, "running");
      assert.equal(room().run_id, second);
      assert.equal(kernel.runs.get(second).status, "running");
      kernel.pushItem(first.returned.run_id, {
        seq: 1,
        kind: "result",
        body: { summary: "大床已记下", evidence_event_ids: ["room-1"] },
      });
      await current.poll();
      assert.equal(room().status, "running");
      assert.equal(room().run_id, second);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("大床已记下")), true);
      const starts = kernel.starts.length;
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      const restored = () => current.snapshot().tasks.find((task) => task.title === "订房");
      assert.equal(restored().status, "running");
      assert.equal(restored().run_id, second);
      await current.poll();
      assert.equal(restored().status, "running");
      kernel.pushItem(second, { seq: 2, kind: "result", body: { summary: "已订大床" } });
      kernel.complete(second, "已订大床");
      await current.poll();
      assert.equal(restored().status, "done");
      assert.equal(restored().status_line, "已完成");
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("已订大床")), true);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("does not deliver to an unknown destination on a known schedule", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await current.postMessage("每天调研", "bind-daily");
      const dailyRun = kernel.starts[0].returned.run_id;
      kernel.runs.get(dailyRun).source_thread_id = "sess-daily";
      kernel.complete(dailyRun, "已设置每日调研");
      await current.poll();
      await current.postMessage("先汇总发票", "bind-other");
      const otherRun = kernel.starts[1].returned.run_id;
      kernel.runs.get(otherRun).source_thread_id = "sess-other";
      kernel.complete(otherRun, "发票好了");
      await current.poll();
      const dailyBubble = current.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
      const starts = kernel.starts.length;
      kernel.pushDelivery({
        key: "daily/1",
        schedule_id: "daily",
        run_id: "run-daily-1",
        destination_id: dailyBubble,
        body: "今日调研",
        disposition: "notify",
      });
      kernel.pushDelivery({
        key: "daily/2",
        schedule_id: "daily",
        run_id: "run-daily-2",
        destination_id: "never-seen-thread",
        body: "不该出现",
        disposition: "notify",
      });
      kernel.pushDelivery({
        key: "daily/3",
        schedule_id: "daily",
        run_id: "run-daily-3",
        destination_id: "sess-other",
        body: "发票进展",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(
        current.snapshot().bubbles.find((bubble) => bubble.id === "b-del-daily/1").body,
        "今日调研\n\n关于「每天调研」",
      );
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("不该出现")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/2").shown, 0);
      assert.equal(
        current.snapshot().bubbles.find((bubble) => bubble.id === "b-del-daily/3").body,
        "发票进展\n\n关于「先汇总发票」",
      );
      current.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("不该出现")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/2").shown, 0);
      kernel.pushDelivery({
        key: "daily/1",
        schedule_id: "daily",
        run_id: "run-daily-1",
        destination_id: dailyBubble,
        body: "今日调研",
        disposition: "notify",
      });
      kernel.pushDelivery({
        key: "daily/2",
        schedule_id: "daily",
        run_id: "run-daily-2",
        destination_id: "never-seen-thread",
        body: "不该出现",
        disposition: "cancelled",
      });
      kernel.pushDelivery({
        key: "daily/4",
        schedule_id: "daily",
        run_id: "run-daily-4",
        destination_id: "never-seen-thread",
        body: "稍后出现",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.id === "b-del-daily/1").length, 1);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/2").disposition, "cancelled");
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/4").shown, 0);
      current.close();
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(join(dataDir, "agent.db"));
      db.prepare("UPDATE runs SET source_thread_id = ? WHERE run_id = ?").run("never-seen-thread", dailyRun);
      db.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("不该出现")), false);
      const later = current.snapshot().bubbles.filter((bubble) => bubble.id === "b-del-daily/4");
      assert.equal(later.length, 1);
      assert.equal(later[0].body, "稍后出现\n\n关于「每天调研」");
      kernel.pushDelivery({
        key: "daily/4",
        schedule_id: "daily",
        run_id: "run-daily-4",
        destination_id: "never-seen-thread",
        body: "稍后出现",
        disposition: "notify",
      });
      await current.poll();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.id === "b-del-daily/4").length, 1);
      assert.equal(kernel.starts.length, starts);
    } finally {
      current.close();
    }
  });

  it("records a cancelled schedule without a reminder", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("每天调研", "sched-cancel");
      const destination = agent.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
      kernel.pushDelivery({
        key: "daily/stop",
        schedule_id: "daily",
        run_id: "run-daily-stop",
        destination_id: destination,
        body: "不该提醒",
        disposition: "cancelled",
      });
      await agent.poll();
      assert.equal(agent.snapshot().deliveries[0].disposition, "cancelled");
      assert.equal(agent.snapshot().deliveries[0].shown, 0);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("不该提醒")), false);
      assert.equal(kernel.starts.length, 1);
    } finally {
      agent.close();
    }
  });

  it("returns an error when a client tool call cannot be carried out", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("处理一下", "bad-calls");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pending(runId, "ask_user", { questions: [] });
      kernel.pending(runId, "send_message", { thread_id: "", text: "草稿" });
      kernel.pending(runId, "remember", { kind: "note", text: "不该保存" });
      await agent.poll();
      assert.equal(agent.snapshot().cards.some((card) => card.question_id?.startsWith("call-")), false);
      assert.equal(agent.snapshot().memory.rules.includes("不该保存"), false);
      assert.deepEqual(kernel.answers.map((item) => item.input.error), [
        "ask_user needs at least one question",
        "send_message needs thread_id and text",
        "remember needs kind about, preference, rule, or log and a line of text",
      ]);
      assert.equal(kernel.runs.get(runId).status, "running");
    } finally {
      agent.close();
    }
  });

  it("starts a queued turn clock at dispatch, preserving the original message time", async () => {
    let now = new Date("2026-12-16T07:00:00Z");
    const { agent, kernel } = await openAgent(() => now);
    try {
      await agent.postMessage("first", "timed1");
      await agent.postMessage("second", "timed2");
      assert.equal(kernel.starts.length, 1);
      now = new Date("2026-12-16T07:01:00Z");
      kernel.complete(kernel.starts[0].returned.run_id, "done");
      await agent.poll();
      const snapshot = agent.snapshot();
      const second = snapshot.bubbles.find(item => item.client_id === "timed2");
      assert.ok(second.created_at.startsWith("2026-12-16T07:00:00"));
      assert.equal(snapshot.sessions.find(item => item.bubble_id === second.id)?.dispatched_at, now.toISOString());
    } finally {
      agent.close();
    }
  });

  it("queues free text behind a pending client question even on a steerable executor", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("choose", "first");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pending(runId, "ask_user", { questions: [{ prompt: "which?", options: ["A", "B"] }] });
      await agent.poll();
      assert.ok(agent.snapshot().cards.some(card => card.type === "question" && card.status === "open"));
      await agent.postMessage("more", "second");
      await agent.poll();
      assert.equal(kernel.inputs.length, 0);
      assert.equal(agent.snapshot().bubbles.find(b => b.client_id === "second").waiting_reason, "next_turn");
    } finally {
      agent.close();
    }
  });

  it("keeps an ask_user card answerable when the same turn also stays quiet", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("先问再静默", "ask-then-quiet");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pending(runId, "stay_quiet", {});
      kernel.pending(runId, "ask_user", { questions: [{ prompt: "每天几点汇报？", options: ["每天 20:00"] }] });
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question" && item.question_id?.startsWith("call-"));
      assert.ok(card);
      assert.equal(card.status, "open");
      assert.equal(kernel.answers.some((item) => item.input.error === "this turn is already quiet"), false);
      await agent.answer(card.id, [{ id: "q1", selected: ["每天 20:00"] }]);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      assert.deepEqual(kernel.answers.at(-1).input.result, { answers: [{ id: "q1", selected: ["每天 20:00"] }] });
      assert.equal(kernel.answers.at(-1).input.clientRequestId, `call-${card.question_id}`);
    } finally {
      agent.close();
    }
  });

  it("shows the reply that follows an answered question under that question", async () => {
    let clock = new Date("2026-12-18T03:00:00.000Z");
    const { agent, kernel } = await openAgent(() => clock);
    try {
      await agent.postMessage("每天总结进展", "answered-follow-up");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pushItem(runId, {
        seq: 1,
        kind: "source",
        body: { thread_id: "sess-ask", output: "unresolved", claimed_status: "completed", request_id: "prompt-ask" },
      });
      kernel.pending(runId, "ask_user", { questions: [{ prompt: "每天几点汇报？", options: ["18:00"] }] });
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question" && item.question_id?.startsWith("call-"));
      assert.equal(card.status, "open");
      assert.equal(agent.snapshot().cards.some((c) => c.type === "unresolved"), false);
      assert.equal(agent.snapshot().activities[0].state, "waiting");
      kernel.pushThreadEvent("sess-ask", {
        record_class: "utterance",
        purpose: "message",
        kind: "assistant",
        direction: "inbound",
        body_text: "请确认时间",
        event: { id: "evt-before", ingested_at: "2026-12-18T03:01:00.000Z", occurred_at: "2026-12-18T03:01:00.000Z" },
      });
      await agent.poll();
      clock = new Date("2026-12-18T03:05:00.000Z");
      await agent.answer(card.id, [{ id: "q1", selected: ["18:00"] }]);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      kernel.pushThreadEvent("sess-ask", {
        record_class: "utterance",
        purpose: "message",
        kind: "assistant",
        direction: "inbound",
        body_text: "已创建每日 18:00 的定时任务",
        event: { id: "evt-after", ingested_at: "2026-12-18T03:06:00.000Z", occurred_at: "2026-12-18T03:06:00.000Z" },
      });
      await agent.poll();
      const snapshot = agent.snapshot();
      assert.equal(snapshot.cards.some((c) => c.type === "unresolved"), false);
      const before = snapshot.bubbles.find((bubble) => bubble.id === "b-src-evt-before");
      assert.equal(before.kind, "source");
      assert.equal(before.projection.association, "unbound");
      const after = snapshot.bubbles.find((bubble) => bubble.id === "b-src-evt-after");
      assert.equal(after.kind, "text");
      assert.equal(after.role, "agent");
      assert.equal(after.projection.association, "bound");
      assert.equal(after.projection.delivery, "shown");
      assert.equal(after.created_at.startsWith(snapshot.bubbles.find((bubble) => bubble.id === card.bubble_id).created_at), true);
      const order = snapshot.bubbles.map((bubble) => bubble.id);
      assert.ok(order.indexOf(card.bubble_id) < order.indexOf("b-src-evt-after"));
      for (const [id, at, request_id] of [["foreign", "03:06:01", "other-request"], ["later", "05:00:00", undefined]]) {
        const stamp = "2026-12-18T" + at + ".000Z";
        kernel.pushThreadEvent("sess-ask", {
          record_class: "utterance", purpose: "message", kind: "assistant", direction: "inbound",
          request_id, body_text: "另一项任务", event: { id, ingested_at: stamp, occurred_at: stamp },
        });
      }
      await agent.poll();
      await agent.poll();
      for (const id of ["foreign", "later"]) {
        assert.equal(agent.snapshot().bubbles.find((item) => item.id === "b-src-" + id).projection.association, "unbound");
      }
    } finally {
      agent.close();
    }
  });

  it("closes a leftover question card after its call has already ended", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("问完就结束", "closed-ask");
      const runId = kernel.starts[0].returned.run_id;
      const call = kernel.pending(runId, "ask_user", { questions: [{ prompt: "继续吗？", options: ["继续"] }] });
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id === call.call_id);
      assert.equal(card.status, "open");
      kernel.settleCall(runId, call.call_id);
      kernel.complete(runId, "已结束");
      await agent.poll();
      const closed = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(closed.status, "expired");
      assert.equal(closed.payload.notice, "这道题已经结束，不用再答");
    } finally {
      agent.close();
    }
  });

  it("rejects a later client tool call after stay_quiet", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("没有要说的", "quiet-then-ask");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pending(runId, "stay_quiet", {});
      await agent.poll();
      kernel.pending(runId, "ask_user", { questions: [{ prompt: "还要问吗？" }] });
      await agent.poll();
      assert.equal(agent.snapshot().cards.some((card) => card.question_id?.startsWith("call-")), false);
      assert.equal(kernel.answers.at(-1).input.error, "this turn is already quiet");
    } finally {
      agent.close();
    }
  });

  it("treats a scheduled stay_quiet as silent", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("看日报", "quiet-dest");
      const runId = kernel.starts[0].returned.run_id;
      kernel.complete(runId, "收到");
      await agent.poll();
      const destination = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "quiet-dest").id;
      kernel.pushExternalCall("run-sched-quiet", "stay_quiet", {}, destination);
      kernel.pushDelivery({
        key: "daily/item-quiet/run-sched-quiet",
        schedule_id: "daily",
        run_id: "run-sched-quiet",
        destination_id: destination,
        request_id: destination,
        app_id: "regenic.agent",
        body: "这句话不该出现",
        disposition: "notify",
        result_kind: "message",
      });
      await agent.poll();
      assert.deepEqual(kernel.answers.at(-1).input.result, { status: "noted" });
      assert.equal(kernel.answers.at(-1).input.quiet, true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("这句话不该出现")), false);
      assert.equal(agent.snapshot().deliveries.some((row) => row.run_id === "run-sched-quiet" && row.disposition === "quiet"), true);
    } finally {
      agent.close();
    }
  });

  it("sends client tools with a front turn when Core and the executor support them", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("问我一个问题", "front-tools");
      const names = (kernel.starts[0].clientTools ?? []).map((tool) => tool.name);
      assert.equal(names.includes("ask_user"), true);
    } finally {
      agent.close();
    }
  });

  it("does not declare client tools when Core lacks the capability", async () => {
    const { agent, kernel } = await openAgent();
    kernel.clientTools = async () => false;
    try {
      await agent.start();
      await agent.postMessage("你好", "no-core-tools");
      assert.equal(kernel.starts[0].clientTools, undefined);
      assert.equal(kernel.starts[0].task.includes("# 工具"), false);
      assert.equal(agent.snapshot().executors.every((item) => item.client_tools !== true), true);
    } finally {
      agent.close();
    }
  });

  it("hides the reply after stay_quiet", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.postMessage("没有要说的", "quiet-call");
      const runId = kernel.starts[0].returned.run_id;
      kernel.pending(runId, "stay_quiet", {});
      await agent.poll();
      assert.deepEqual(kernel.answers.at(-1).input.result, { status: "noted" });
      kernel.complete(runId, "这句话不该出现");
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("这句话不该出现")), false);
    } finally {
      agent.close();
    }
    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    try {
      await restarted.poll();
      assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("这句话不该出现")), false);
    } finally {
      restarted.close();
    }
  });

  it("corrects a false confirmation from the durable receipt without losing other answers", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await agent.postMessage("我记住了我在星洲的办公地址。顺便算一下 6 × 7。", "recall");
      const run = kernel.starts[0].returned.run_id;
      kernel.pending(run, "remember", { kind: "about", text: "work.location|我记住了我在星洲的办公地址。" });
      await agent.poll();
      assert.deepEqual(kernel.answers.at(-1).input.result, { status: "ignored", message: "本次未保存记忆" });
      kernel.complete(run, "已将星洲的办公地址记入地点记忆。6 × 7 = 42。");
      await agent.poll();
      function check() {
        const s = current.snapshot();
        assert.deepEqual(s.memory.facts, []);
        assert.deepEqual(s.bubbles.filter(b => b.memory_result).map(b => b.memory_result), ["本次未保存记忆"]);
        assert.deepEqual(s.bubbles.filter(b => b.role === "agent" && b.kind === "text").map(b => b.body),
          ["本次未保存记忆。6 × 7 = 42。"]);
      }
      check();
      agent.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      check();
      await current.postMessage("讨论文案", "other");
      kernel.complete(kernel.starts.at(-1).returned.run_id, "已记住。");
      await current.poll();
      assert.ok(current.snapshot().bubbles.some(b => b.body === "已记住。"));
    } finally { current.close(); }
  });

  it("reports separate outcomes in one run and keeps blocked writes out of memory", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.manageMemory({ action: "mode", mode: "auto" });
      await agent.postMessage("我在上海工作。简短点。", "multi");
      const run = kernel.starts[0].returned.run_id;
      for (const proposal of [
        { kind: "about", key: "work.location", text: "我在上海工作" },
        { kind: "preference", key: "response.length", text: "简短点", operation: "observe" },
        { kind: "about", key: "user.name", text: "我叫阿年" },
      ]) {
        kernel.pending(run, "v1_remember", { ...proposal, evidence: proposal.text });
        await agent.poll();
      }
      kernel.complete(run, "都办好了。");
      await agent.poll();
      const s = agent.snapshot();
      assert.match(s.bubbles.find(b => b.client_id === "multi").memory_result, /已保存记忆.*仅列为候选.*未保存记忆/);
      assert.equal(s.memory.facts.length, 2);
      const fact = s.memory.facts.find(f => f.key === "work.location");
      await agent.manageMemory({ action: "pin", id: fact.id, revision: fact.revision });
      await agent.postMessage("我在杭州工作", "conflict");
      const next = kernel.starts.at(-1).returned.run_id;
      kernel.pending(next, "remember", { kind: "about", text: "work.location|我在杭州工作" });
      await agent.poll();
      kernel.complete(next, "已更新记忆。");
      await agent.poll();
      assert.ok(agent.snapshot().bubbles.some(b => b.body === "存在冲突，未覆盖原记忆。"));
      assert.equal(agent.snapshot().memory.facts.find(f => f.id === fact.id).text, "我在上海工作");
    } finally { agent.close(); }
  });

  it("binds accepted steer evidence, retries a lost receipt without resurrecting a deletion", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let current = agent;
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("开始", "first");
      await agent.postMessage("记住我住在杭州", "follow");
      assert.equal(kernel.starts.length, 1);
      const id = kernel.starts[0].returned.run_id;
      const args = { kind: "about", key: "user.residence", text: "我住在杭州" };
      const call = kernel.pending(id, "remember", args);
      kernel.answerError = new Error("lost receipt");
      await agent.poll();
      const [fact] = agent.snapshot().memory.facts;
      assert.equal(fact.source.text, "记住我住在杭州");
      await agent.manageMemory({ action: "delete", id: fact.id, revision: fact.revision });
      agent.close();
      current = new PersonalAgent({ dataDir, kernel });
      await current.start();
      for (let i = 0; i < 2; i++) {
        kernel.runs.get(id).pending_calls = [call];
        kernel.statusMoves.add(id);
        await current.poll();
      }
      assert.ok(kernel.answers.filter(a => a.input.callId === call.call_id && a.input.result.status === "saved").length >= 2);
      assert.deepEqual(current.snapshot().bubbles.filter(b => b.memory_result).map(b => b.memory_result), ["已保存记忆"]);
      kernel.pending(id, "remember", args);
      await current.poll();
      assert.deepEqual(current.snapshot().memory.facts, []);
    } finally { current.close(); }
  });

  it("shares global facts across executors and keeps conversation facts out of other chats and tasks", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.manageMemory({ action: "mode", mode: "auto" });
      await agent.acceptMessages([{ text: "我在上海工作。我用中文。", clientId: "scope1" }], "c-alpha", "inst-a");
      await agent.poll();
      const first = kernel.starts[0].returned.run_id;
      kernel.pending(first, "remember", { kind: "about", key: "work.location", text: "我在上海工作" });
      kernel.pending(first, "remember", { kind: "preference", key: "response.language", text: "我用中文", scope: "conversation" });
      kernel.pending(first, "start_task", { title: "周报", instruction: "整理" });
      await agent.poll();
      assert.equal(kernel.starts[1].context?.memory, undefined);
      kernel.pending(kernel.starts[1].returned.run_id, "remember", { kind: "about", key: "user.name", text: "我叫小白" });
      await agent.poll();
      assert.equal(agent.snapshot().memory.facts.length, 2);
      kernel.complete(first, "好的");
      await agent.poll();
      await agent.acceptMessages([{ text: "试试", clientId: "scope2" }], "c-beta", "inst-b");
      await agent.poll();
      const beta = kernel.starts.at(-1);
      assert.equal(beta.executorId, "inst-b");
      assert.equal(beta.context.memory.facts[0].text, "我在上海工作");
      assert.deepEqual(beta.context.memory.preferences, []);
      kernel.complete(beta.returned.run_id, "好的");
      await agent.poll();
      await agent.acceptMessages([{ text: "看看", clientId: "scope3" }], "c-alpha", "inst-a");
      await agent.poll();
      const alpha = kernel.starts.at(-1);
      assert.equal(alpha.context.memory.preferences[0].text, "我用中文");
      assert.equal(JSON.stringify(alpha.context.memory).includes("bubble"), false);
    } finally { agent.close(); }
  });

  it("learns only with direct evidence, sends changed facts once, then clears the chain", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      const input = { kind: "about", key: "work.location", text: "我在上海工作" };
      const turn = async (message, args) => {
        await agent.postMessage(message, "memory-" + kernel.starts.length);
        const start = kernel.starts.at(-1);
        const id = start.returned.run_id;
        if (args) {
          assert.ok(start.clientTools.some(tool => tool.name === "v1_remember"));
          kernel.pending(id, "v1_remember", args);
          await agent.poll();
        }
        kernel.complete(id, "好的");
        await agent.poll();
        return start;
      };
      assert.equal(agent.snapshot().memory.mode, "explicit");
      await turn(input.text, input);
      await turn("记住我的名字", input);
      assert.deepEqual(agent.snapshot().memory.facts, []);
      await agent.manageMemory({ action: "mode", mode: "auto" });
      await turn(input.text, input);
      const [first] = agent.snapshot().memory.facts;
      assert.equal(first.source.text, input.text);
      assert.equal(agent.snapshot().memory.about.includes("上海工作"), false);
      const next = await turn("继续");
      assert.deepEqual(next.context.memory.facts, [{ key: input.key, text: input.text }]);
      assert.equal((await turn("不变")).context, undefined);
      await turn("我在杭州工作", { ...input, text: "我在杭州工作" });
      const updated = agent.snapshot().memory.facts[0];
      assert.equal(updated.id, first.id);
      assert.equal(updated.text, "我在杭州工作");
      assert.equal((await turn("看看")).context.memory.facts[0].text, updated.text);
      await agent.manageMemory({ action: "mode", mode: "paused" });
      assert.deepEqual((await turn("记住我在上海工作", input)).context.memory.facts, []);
      assert.equal(agent.snapshot().memory.facts[0].text, updated.text);
      await agent.manageMemory({ action: "mode", mode: "auto" });
      assert.equal((await turn("再看")).context.memory.facts[0].text, updated.text);
      await agent.manageMemory({ action: "delete", id: updated.id, revision: updated.revision });
      assert.deepEqual((await turn("清空")).context.memory.facts, []);
      assert.equal((await turn("不重复清空")).context, undefined);
    } finally { agent.close(); }
  });

  it("records a remembered line from the protocol", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("记住我周五不在", "mem");
      assert.equal(agent.snapshot().memory.rules, "");
      kernel.pending(kernel.starts[0].returned.run_id, "remember", {"kind": "rule", "text": "我周五不在"});
      await agent.poll();
      const snapshot = agent.snapshot();
      assert.equal(snapshot.memory.rules, "");
      assert.deepEqual(snapshot.memory.facts.map(f => [f.kind, f.text]), [["rule", "我周五不在"]]);
      const { id, revision } = snapshot.memory.facts[0];
      await agent.manageMemory({ action: "delete", id, revision });
      assert.deepEqual(agent.snapshot().memory.facts, []);
      assert.equal(agent.snapshot().memory.rules, "");
      assert.deepEqual(agent.snapshot().memory.recent, []);
    } finally {
      agent.close();
    }
  });

  it("keeps the default role until the user writes one, and previews a draft", async () => {
    const { agent, dataDir } = await openAgent();
    try {
      const { DEFAULT_ROLE } = require("../dist/memory");
      assert.equal(agent.snapshot().memory.role, DEFAULT_ROLE);
      assert.equal(agent.snapshot().memory.default_role, DEFAULT_ROLE);
      const draft = agent.promptPreview({ role: "你是我的写作搭档。", rules: "先给结论" });
      assert.deepEqual(draft.filter((section) => section.source === "user").map((section) => section.field), ["role", "about", "rules"]);
      assert.equal(draft[0].text, "# 你的角色\n你是我的写作搭档。");
      assert.equal(agent.snapshot().memory.role, DEFAULT_ROLE);
      await agent.saveMemory({ role: "你是我的写作搭档。" });
      assert.equal(agent.snapshot().memory.role, "你是我的写作搭档。");
      await agent.saveMemory({ role: DEFAULT_ROLE });
      assert.equal(readFileSync(join(dataDir, "role.md"), "utf8"), "");
      await agent.saveMemory({ role: "" });
      assert.equal(agent.snapshot().memory.role, DEFAULT_ROLE);
    } finally {
      agent.close();
    }
  });

  it("saves edited memory and uses it on the next turn", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.saveMemory({
        about: "时区：Asia/Shanghai\n叫我阿年",
        rules: "先给结论\n不要用表情",
        log: "- 改过今天的记录",
      });
      const snapshot = agent.snapshot();
      assert.equal(snapshot.memory.about, "时区：Asia/Shanghai\n叫我阿年");
      assert.equal(snapshot.memory.rules, "先给结论\n不要用表情");
      assert.equal(snapshot.memory.log, "- 改过今天的记录");
      assert.match(readFileSync(join(dataDir, "rules.md"), "utf8"), /先给结论/);
      await agent.postMessage("按新规则来", "edited-memory");
      assert.match(kernel.starts[0].task, /# 规则\n一直遵守：\n先给结论\n不要用表情/);
      assert.match(kernel.starts[0].task, /# 关于用户\n时区：Asia\/Shanghai\n叫我阿年/);
      assert.equal(kernel.starts[0].task.includes("改过今天的记录"), false);
      assert.equal(kernel.starts[0].context.today, "- 改过今天的记录");
    } finally {
      agent.close();
    }
  });

  it("does not send when the user cancels, and can still answer after a restart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("发给财务", "send");
    kernel.pending(kernel.starts[0].returned.run_id, "send_message", {"thread_id": "demo:room", "text": "本周合计 200"});
    await agent.poll();
    const send = agent.snapshot().cards.find((card) => card.type === "send");
    await agent.cancelSend(send.id);
    assert.equal(kernel.replies.length, 0);
    assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "cancelled");
    kernel.complete(kernel.starts[0].returned.run_id, "没有发出");
    await agent.poll();

    await agent.postMessage("还有一个问题", "ask");
    const runId = kernel.starts[1].returned.run_id;
    const run = kernel.runs.get(runId);
    run.status = "waiting_human";
    run.questions = [{
      question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
      prompt: "金额对吗？",
      options: ["对"],
      items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
    }];
    await agent.poll();
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    const question = restarted.snapshot().cards.find((card) => card.type === "question");
    assert.equal(question.status, "open");
    await restarted.answer(question.id, [{ id: "q", selected: ["对"] }]);
    const native = kernel.answers.filter((item) => item.input.questionId);
    assert.equal(native.length, 1);
    assert.equal(native[0].runId, runId);
    assert.equal(native[0].input.questionId, question.question_id);
    assert.equal(restarted.snapshot().cards.find((card) => card.id === question.id).status, "done");
    restarted.close();
  });

  it("switches the installation id and leaves the label as display only", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("你好", "hi");
      assert.equal(kernel.starts[0].executorId, "inst-b");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.kind === "handover"), true);
    } finally {
      agent.close();
    }
  });

  it("keeps a checked or typed answer when the chat is polled again", () => {
    const page = agentPageHtml();
    assert.match(page, /retainCardChoices\(chat/);
    assert.match(page, /validateAnswers\(/);
    const composer = page.slice(page.indexOf("onsubmit = "), page.indexOf("chat.onclick"));
    const fetchAt = composer.indexOf("await fetch");
    const clearAt = composer.indexOf('draft.value = ""');
    assert.ok(clearAt > 0 && fetchAt > clearAt);
    assert.equal(page.includes("localStorage"), false);
    assert.match(page, /if \(!text \|\| !ready\) return/);
    assert.match(page, /sendButton\.disabled = !ready/);
    assert.match(composer, /outgoing\.push\(\{/);
    assert.match(composer, /void deliverQueue\(\)/);
    assert.match(page, /pagehide/);
    assert.match(page, /keepalive: true/);
    assert.equal(composer.includes("reassigned"), false);
    assert.equal(composer.includes("sending"), false);
    assert.match(composer, /client_id: item\.clientId/);
    assert.equal(composer.includes("seq:"), false);
    assert.match(page, /发送失败，重试/);
    assert.match(page, /排队中/);
    assert.match(page, /发送中/);
    assert.match(page, /已发送/);
    assert.match(page, /data-act="stop"/);
    assert.match(page, /\/api\/tasks\//);
    assert.match(page, /data-act="retarget"/);
    assert.match(page, /data-act="cancel-queued"/);
    assert.match(page, /allowed_actions/);
    assert.match(page, /data-act="check-queued"/);
    assert.equal(page.includes('status === "原来的执行器暂时不在，这条会等它回来"'), false);
    assert.match(page, /改到当前执行器/);
    assert.match(page, /继续等待/);
    assert.match(page, /正在发送/);
    assert.match(page, /结果还没确认/);
    assert.match(page, /查看原会话/);
    assert.match(page, /openRecord\(\{ target: "thread"/);
    const answerClick = page.slice(page.indexOf("chat.onclick"), page.indexOf("async function refresh"));
    const hintAt = answerClick.indexOf("note.textContent");
    const stopAt = answerClick.indexOf("return;", hintAt);
    const submitAt = answerClick.indexOf("await submitAction(button, path");
    assert.ok(hintAt > 0 && stopAt > hintAt && stopAt < submitAt);
    assert.match(page, /"checkbox" : "radio"/);
    assert.match(page, /data-custom/);
    assert.match(page, /正在核对/);
    assert.match(page, /已收到，正在继续任务/);
    const yes = {
      value: "Yes",
      checked: true,
      getAttribute() {
        return null;
      },
      closest(selector) {
        if (selector === "[data-card]") return card;
        if (selector === "[data-question]") return question;
        return null;
      },
    };
    const note = {
      value: "补充",
      checked: false,
      getAttribute(name) {
        return name === "data-custom" ? "" : null;
      },
      closest(selector) {
        if (selector === "[data-card]") return card;
        if (selector === "[data-question]") return question;
        return null;
      },
    };
    const question = {
      getAttribute(name) {
        return name === "data-question" ? "q" : null;
      },
      querySelectorAll() {
        return [yes];
      },
      querySelector(selector) {
        return selector === "input[data-custom]" ? note : null;
      },
    };
    const card = {
      getAttribute(name) {
        return name === "data-card" ? "card-1" : null;
      },
      querySelector(selector) {
        return selector === '[data-question="q"]' ? question : null;
      },
    };
    let replaced = 0;
    const chat = {
      markup: null,
      html: "",
      getAttribute(name) {
        return name === "data-markup" ? this.markup : null;
      },
      setAttribute(name, value) {
        if (name === "data-markup") this.markup = value;
      },
      querySelectorAll(selector) {
        return selector === "input" ? [yes, note] : [];
      },
      querySelector(selector) {
        return selector === '[data-card="card-1"]' ? card : null;
      },
      set innerHTML(value) {
        replaced += 1;
        yes.checked = false;
        note.value = "";
        this.html = value;
      },
      get innerHTML() {
        return this.html;
      },
    };
    const html = '<div data-card="card-1"></div>';
    retainCardChoices(chat, html);
    assert.equal(replaced, 1);
    assert.equal(yes.checked, true);
    assert.equal(note.value, "补充");
    retainCardChoices(chat, html);
    assert.equal(replaced, 1);
    assert.equal(yes.checked, true);
    assert.equal(note.value, "补充");
  });

  it("keeps expanded progress, focus, and drafts across two open questions", () => {
    const page = agentPageHtml();
    assert.match(page, /data-unnamed/);
    assert.match(page, /data-progress/);
    assert.match(page, /没有可提交的身份/);
    assert.match(page, /item\.read_only === true/);
    assert.match(page, /payload\.thread_id/);
    const progress = {
      open: true,
      getAttribute(name) {
        return name === "data-progress" ? "b-act-1" : null;
      },
    };
    let focused = null;
    const draft = {
      id: "draft",
      value: "还没发出去",
      selectionStart: 2,
      selectionEnd: 4,
      focus() { focused = "draft"; },
      setSelectionRange(start, end) {
        this.selectionStart = start;
        this.selectionEnd = end;
      },
    };
    const field = {
      value: "草稿答案",
      getAttribute(name) {
        return name === "data-custom" ? "" : null;
      },
      focus() { focused = "field"; },
      closest(selector) {
        if (selector === "[data-card]") return card;
        if (selector === "[data-question]") return question;
        return null;
      },
    };
    const question = {
      getAttribute(name) {
        return name === "data-question" ? "q-ok" : null;
      },
      querySelector(selector) {
        return selector === "input[data-custom]" ? field : null;
      },
      querySelectorAll() {
        return [];
      },
    };
    const card = {
      getAttribute(name) {
        return name === "data-card" ? "card-1" : null;
      },
      querySelector(selector) {
        return selector === '[data-question="q-ok"]' ? question : null;
      },
    };
    const doc = {
      activeElement: field,
      getElementById(id) {
        return id === "draft" ? draft : null;
      },
    };
    let html = "";
    const chat = {
      markup: null,
      ownerDocument: doc,
      getAttribute(name) {
        return name === "data-markup" ? this.markup : null;
      },
      setAttribute(name, value) {
        if (name === "data-markup") this.markup = value;
      },
      querySelectorAll(selector) {
        if (selector === "input") return [field];
        if (selector === "details[open]") return [progress];
        return [];
      },
      querySelector(selector) {
        if (selector === '[data-card="card-1"]') return card;
        if (selector === 'details[data-progress="b-act-1"]') return progress;
        return null;
      },
      set innerHTML(value) {
        html = value;
        progress.open = false;
        field.value = "";
        focused = null;
      },
      get innerHTML() {
        return html;
      },
    };
    const next = '<div data-card="card-1"><div data-question="q-ok"></div><div data-unnamed="1">这道不能提交</div><details data-progress="b-act-1"></details></div>';
    retainCardChoices(chat, next);
    assert.equal(progress.open, true);
    assert.equal(field.value, "草稿答案");
    assert.equal(focused, "field");
    assert.equal(draft.value, "还没发出去");
    assert.match(html, /这道不能提交/);
    doc.activeElement = draft;
    retainCardChoices(chat, `${next}<span>更新</span>`);
    assert.equal(focused, "draft");
    assert.equal(draft.selectionStart, 2);
    assert.equal(draft.selectionEnd, 4);
    assert.equal(draft.value, "还没发出去");
    assert.equal(progress.open, true);
  });

  it("serves the page only to the extension host", async () => {
    const { agent } = await openAgent();
    const server = await startAgentServer({ agent, pageSecret: "page-secret", port: 0, pollMs: 60_000 });
    try {
      const denied = await fetch(`${server.url}/api/state`);
      assert.equal(denied.status, 401);
      const page = await fetch(server.url, { headers: { "x-regenic-page-secret": "page-secret" } });
      const html = await page.text();
      assert.match(html, /发消息…/);
      assert.match(html, /"checkbox" : "radio"/);
      assert.match(html, /data-custom/);
      assert.match(html, /正在核对/);
      assert.match(html, /data-memory="rules"/);
      assert.match(html, /\/api\/memory/);
      const saved = await fetch(`${server.url}/api/memory`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-regenic-page-secret": "page-secret",
        },
        body: JSON.stringify({ about: "时区：Asia/Shanghai", rules: "先给结论\n保持简洁", log: "- 写过记忆" }),
      });
      assert.equal(saved.status, 200);
      const memoryState = await saved.json();
      assert.equal(memoryState.memory.rules, "先给结论\n保持简洁");
      const posted = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-regenic-page-secret": "page-secret",
        },
        body: JSON.stringify({ text: "在吗", client_id: "web-1" }),
      });
      assert.equal(posted.status, 201);
      const state = await posted.json();
      assert.equal(state.bubbles.some((bubble) => bubble.body === "在吗"), true);
    } finally {
      await server.close();
      agent.close();
    }
  });

  it("answers /health while the agent is still recovering and serves state once it is ready", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const lifecycle = new AgentLifecycle(() => {
      const agent = new PersonalAgent({ dataDir, kernel: new FakeKernel(), timeZone: "Asia/Shanghai" });
      const start = agent.start.bind(agent);
      agent.start = async () => { await gate; await start(); };
      return agent;
    }, { pollMs: 60_000, log: () => {} });
    const server = await startAgentServer({ lifecycle, pageSecret: "page-secret" });
    const headers = { "x-regenic-page-secret": "page-secret" };
    try {
      lifecycle.begin();
      const health = await fetch(`${server.url}/health`, { headers });
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true, phase: "starting" });
      const page = await fetch(server.url, { headers });
      assert.equal(page.status, 200);
      assert.match(await page.text(), /助手正在启动/);
      const early = await fetch(`${server.url}/api/state`, { headers });
      assert.equal(early.status, 503);
      assert.equal(early.headers.get("retry-after"), "1");
      assert.equal((await early.json()).error.code, "starting");
      const write = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ text: "早到", client_id: "early" }),
      });
      assert.equal(write.status, 503);
      release();
      for (let i = 0; i < 100 && lifecycle.phase !== "ready"; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(lifecycle.phase, "ready");
      const state = await fetch(`${server.url}/api/state`, { headers });
      assert.equal(state.status, 200);
      assert.equal((await state.json()).bubbles.some((bubble) => bubble.client_id === "early"), false);
    } finally {
      await server.close();
      lifecycle.close();
    }
  });

  it("reopens the agent after a failed start instead of leaving the process unreachable", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const opened = [];
    const lifecycle = new AgentLifecycle(() => {
      const agent = new PersonalAgent({ dataDir, kernel: new FakeKernel(), timeZone: "Asia/Shanghai" });
      opened.push(agent);
      if (opened.length === 1) agent.start = async () => { throw new Error("kernel down"); };
      return agent;
    }, { pollMs: 60_000, retryMs: () => 20, log: () => {} });
    const server = await startAgentServer({ lifecycle, pageSecret: "page-secret" });
    const headers = { "x-regenic-page-secret": "page-secret" };
    const logged = console.error;
    console.error = () => {};
    try {
      lifecycle.begin();
      for (let i = 0; i < 100 && lifecycle.phase !== "failed"; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      assert.equal(lifecycle.phase, "failed");
      assert.equal(lifecycle.error, "kernel down");
      const health = await fetch(`${server.url}/health`, { headers });
      assert.equal(health.status, 200);
      const failed = await fetch(`${server.url}/api/state`, { headers });
      assert.equal(failed.status, 503);
      assert.equal((await failed.json()).error.code, "start_failed");
      for (let i = 0; i < 100 && lifecycle.phase !== "ready"; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(lifecycle.phase, "ready");
      assert.equal(opened.length, 2);
      assert.equal(lifecycle.agent, opened[1]);
      assert.equal((await fetch(`${server.url}/api/state`, { headers })).status, 200);
    } finally {
      console.error = logged;
      await server.close();
      lifecycle.close();
    }
  });

  it("keeps an empty answer on the card until the user picks one", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("还有一个问题", "ask");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"], multi: false, custom: false }],
      }];
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      await assert.rejects(() => agent.answer(card.id, [{ id: "q", selected: [] }]), /请选择一个/);
      assert.equal(kernel.answers.length, 0);
      const held = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(held.status, "open");
      assert.equal(held.payload.notice, "请选择一个");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, 1);
      assert.equal(kernel.answers[0].input.answers[0].selected[0], "对");
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("keeps a question without a submit id and refuses the rest of the card", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("两道题", "ask-two");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_bbbbbbbbbbbbbbbbbbbbbbbb",
        prompt: "两道题",
        options: [],
        items: [
          { id: "q-ok", prompt: "可以答", options: [], multi: false, custom: true },
          { id: "", prompt: "这道不能提交", options: ["甲"], multi: false, custom: false },
        ],
      }];
      await agent.poll();
      const cards = agent.snapshot().cards.filter((item) => item.type === "question");
      assert.equal(cards.length, 1);
      assert.equal(cards[0].payload.items.some((item) => item.id === "" && item.prompt === "这道不能提交"), true);
      await assert.rejects(
        () => agent.answer(cards[0].id, [{ id: "q-ok", selected: [], custom: "好" }]),
        /没有可提交的身份/,
      );
      assert.equal(kernel.answers.length, 0);
      assert.equal(agent.snapshot().cards.find((item) => item.id === cards[0].id).status, "open");
    } finally {
      agent.close();
    }
  });

  it("keeps a read-only question beside an answerable one and names the session", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("两道题", "ask-ro");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.source_thread_id = "sess-ro";
      run.questions = [{
        question_id: "q_cccccccccccccccccccccccc",
        prompt: "只读和可答",
        options: [],
        items: [
          { id: "q-ok", prompt: "可以答", options: ["好"], multi: false, custom: false },
          { id: "dup", prompt: "重复身份", options: ["甲"], multi: false, custom: false, read_only: true },
        ],
      }];
      await agent.poll();
      const cards = agent.snapshot().cards.filter((item) => item.type === "question");
      assert.equal(cards.length, 1);
      assert.equal(cards[0].payload.thread_id, "sess-ro");
      assert.equal(cards[0].payload.items[1].read_only, true);
      assert.equal(cards[0].payload.items[1].id, "dup");
      await assert.rejects(
        () => agent.answer(cards[0].id, [{ id: "q-ok", selected: ["好"] }]),
        /没有可提交的身份/,
      );
      assert.equal(kernel.answers.length, 0);
      assert.equal(agent.snapshot().cards.find((item) => item.id === cards[0].id).status, "open");
      const other = {
        question_id: "q_dddddddddddddddddddddddd",
        prompt: "另一问",
        options: ["继续"],
        items: [{ id: "channel", prompt: "另一问", options: ["继续"], multi: false, custom: false }],
      };
      run.questions = [run.questions[0], other];
      await agent.poll();
      const open = agent.snapshot().cards.filter((item) => item.type === "question" && item.status === "open");
      assert.equal(open.length, 2);
      assert.equal(open.find((item) => item.question_id === other.question_id).payload.items[0].id, "channel");
    } finally {
      agent.close();
    }
  });

  it("reopens a rejected answer and only holds the card when delivery is unknown", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("还有一个问题", "ask");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"], multi: false, custom: false }],
      }];
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      kernel.answerError = new KernelRequestError(400, "invalid_config", "An answer needs a selection or custom text");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      const rejected = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(rejected.status, "open");
      assert.equal(rejected.client_request_id, null);
      assert.match(rejected.payload.notice, /selection or custom text/);
      assert.equal(kernel.answers.length, 1);
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, 2);
      assert.notEqual(kernel.answers[0].input.clientRequestId, kernel.answers[1].input.clientRequestId);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      kernel.complete(kernel.starts[0].returned.run_id, "好");
      await agent.poll();

      await agent.postMessage("再问一次", "ask-2");
      const second = kernel.runs.get(kernel.starts[1].returned.run_id);
      second.status = "waiting_human";
      second.questions = [{
        question_id: "q_bbbbbbbbbbbbbbbbbbbbbbbb",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"], multi: false, custom: false }],
      }];
      await agent.poll();
      const again = agent.snapshot().cards.find((item) => item.question_id === "q_bbbbbbbbbbbbbbbbbbbbbbbb");
      kernel.answerError = new KernelRequestError(502, "unavailable", "连接中断");
      await agent.answer(again.id, [{ id: "q", selected: ["对"] }]);
      const checking = agent.snapshot().cards.find((item) => item.id === again.id);
      assert.equal(checking.status, "checking");
      assert.equal(checking.client_request_id, kernel.answers.at(-1).input.clientRequestId);
      const sent = kernel.answers.length;
      await agent.answer(again.id, [{ id: "q", selected: ["不对"] }]);
      await agent.poll();
      assert.equal(kernel.answers.length, sent);
      assert.equal(agent.snapshot().cards.find((item) => item.id === again.id).status, "checking");
    } finally {
      agent.close();
    }
  });

  it("submits free text and an optional custom answer", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("补充一下", "free");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_cccccccccccccccccccccccc",
        prompt: "补充说明",
        options: [],
        items: [{ id: "note", prompt: "补充说明", options: [], multi: false, custom: true }],
      }];
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      await assert.rejects(() => agent.answer(card.id, [{ id: "note", selected: [] }]), /请填写回答/);
      assert.equal(kernel.answers.length, 0);
      await agent.answer(card.id, [{ id: "note", selected: [], custom: "下周一" }]);
      assert.equal(kernel.answers[0].input.answers[0].custom, "下周一");
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      kernel.complete(kernel.starts[0].returned.run_id, "记下了");
      await agent.poll();

      await agent.postMessage("也可以自己写", "custom");
      const other = kernel.runs.get(kernel.starts[1].returned.run_id);
      other.status = "waiting_human";
      other.questions = [{
        question_id: "q_dddddddddddddddddddddddd",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"], multi: false, custom: true }],
      }];
      await agent.poll();
      const custom = agent.snapshot().cards.find((item) => item.question_id === "q_dddddddddddddddddddddddd");
      await agent.answer(custom.id, [{ id: "q", selected: [], custom: "改成 300" }]);
      assert.equal(kernel.answers.at(-1).input.answers[0].custom, "改成 300");
      assert.equal(agent.snapshot().cards.find((item) => item.id === custom.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("shows one card per open question and submits the group once", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("两问", "parallel-q");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_parallel",
        prompt: "渠道？\n范围？",
        options: ["文件", "今天"],
        items: [
          { id: "channel", prompt: "渠道？", options: ["文件", "邮件"], multi: false, custom: false },
          { id: "scope", prompt: "范围？", options: ["今天", "本周"], multi: false, custom: false },
        ],
      }];
      await agent.poll();
      const cards = agent.snapshot().cards.filter((card) => card.question_id === "q_parallel");
      assert.equal(cards.length, 2);
      assert.deepEqual(cards.map((card) => card.payload.items.map((item) => item.id)).sort(), [["channel"], ["scope"]]);
      const channel = cards.find((card) => card.payload.items[0].id === "channel");
      const scope = cards.find((card) => card.payload.items[0].id === "scope");
      await agent.answer(channel.id, [{ id: "channel", selected: ["文件"] }]);
      assert.equal(kernel.answers.length, 0);
      assert.equal(kernel.starts.length, 1);
      const held = agent.snapshot().cards.find((card) => card.id === channel.id);
      assert.equal(held.status, "open");
      assert.match(held.payload.notice, /其余问题/);
      assert.equal(agent.snapshot().cards.find((card) => card.id === scope.id).status, "open");
      await agent.answer(scope.id, [{ id: "scope", selected: ["今天"] }]);
      assert.equal(kernel.answers.length, 1);
      assert.equal(kernel.answers[0].input.questionId, "q_parallel");
      assert.deepEqual(
        kernel.answers[0].input.answers.map((item) => [item.id, item.selected[0]]),
        [["channel", "文件"], ["scope", "今天"]],
      );
      assert.equal(kernel.starts.length, 1);
      assert.equal(
        agent.snapshot().cards.filter((card) => card.question_id === "q_parallel" && card.status === "done").length,
        2,
      );
    } finally {
      agent.close();
    }
  });

  it("keeps parallel questions, a reused session, and one later answer apart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("第一件", "acc-a");
    const first = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "acc-a");
    const runA = kernel.starts[0].returned.run_id;
    kernel.pushItem(runA, {
      seq: 1,
      kind: "source",
      body: { thread_id: "sess-shared", output: "unresolved", request_id: "prompt-acc" },
    });
    await agent.poll();
    kernel.complete(runA, "");
    await agent.poll();
    assert.match(
      agent.snapshot().bubbles.find((bubble) => bubble.id === `b-${runA}-empty`).body,
      /没有收到可显示的结果/,
    );

    await agent.postMessage("第二件", "acc-b");
    const second = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "acc-b");
    const runB = kernel.starts[1].returned.run_id;
    kernel.pushItem(runB, { seq: 1, kind: "source", body: { thread_id: "sess-shared", output: "unresolved" } });
    const live = kernel.runs.get(runB);
    live.status = "waiting_human";
    live.questions = [{
      question_id: "q_acc",
      prompt: "渠道？\n范围？",
      options: ["文件", "今天"],
      items: [
        { id: "channel", prompt: "渠道？", options: ["文件"], multi: false, custom: false },
        { id: "scope", prompt: "范围？", options: ["今天"], multi: false, custom: false },
      ],
    }];
    await agent.poll();
    const cards = agent.snapshot().cards.filter((card) => card.question_id === "q_acc");
    assert.equal(cards.length, 2);
    const channel = cards.find((card) => card.payload.items[0].id === "channel");
    const scope = cards.find((card) => card.payload.items[0].id === "scope");
    await agent.answer(channel.id, [{ id: "channel", selected: ["文件"] }]);
    assert.equal(kernel.answers.length, 0);
    assert.equal(agent.snapshot().cards.find((card) => card.id === scope.id).status, "open");

    kernel.pushThreadEvent("sess-shared", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      body_text: "晚到且未归属",
      event: { id: "evt-loose", ingested_at: "2026-12-18T05:00:00.000Z", occurred_at: "2026-12-18T05:00:00.000Z" },
    });
    kernel.pushThreadEvent("sess-shared", {
      record_class: "utterance",
      purpose: "message",
      kind: "assistant",
      direction: "inbound",
      request_id: "prompt-acc",
      body_text: "核对上的回答",
      event: { id: "evt-acc", ingested_at: "2026-12-18T05:01:00.000Z", occurred_at: "2026-12-18T05:01:00.000Z" },
    });
    await agent.poll();
    const loose = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-loose");
    const answer = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-evt-acc");
    assert.equal(loose.kind, "source");
    assert.equal(loose.projection.association, "unbound");
    assert.equal(loose.projection.source_thread_id, "sess-shared");
    assert.equal(loose.created_at.startsWith(first.created_at), false);
    assert.equal(loose.created_at.startsWith(second.created_at), false);
    assert.equal(answer.kind, "text");
    assert.equal(answer.role, "agent");
    assert.equal(answer.projection.association, "bound");
    assert.equal(answer.projection.delivery, "shown");
    assert.equal(answer.created_at.startsWith(first.created_at), true);
    assert.equal(answer.created_at.startsWith(second.created_at), false);
    assert.equal(
      agent.snapshot().sessions.find((item) => item.bubble_id === loose.id).thread_id,
      "sess-shared",
    );
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "核对上的回答").length, 1);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    assert.equal(agent.snapshot().cards.find((card) => card.id === scope.id).status, "open");
    assert.equal(kernel.starts.length, 2);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "核对上的回答").length, 1);
    assert.equal(kernel.starts.length, 2);
    agent.close();

    const restarted = new PersonalAgent({ dataDir, kernel });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-acc" && bubble.kind === "text").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === "b-src-evt-loose" && bubble.kind === "source").length, 1);
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("没有收到可显示的结果")), false);
    assert.equal(kernel.starts.length, 2);
    restarted.close();
  });

  it("continues each background task from its own question, including after a restart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("两件事", "c1");
    kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销汇总", "instruction": "汇总发票"});
    kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "订房", "instruction": "选酒店"});
    await agent.poll();
    const invoice = kernel.starts.find((item) => item.task.includes("汇总发票"));
    const room = kernel.starts.find((item) => item.task.includes("选酒店"));
    kernel.pending(invoice.returned.run_id, "ask_user", {"questions": [{"prompt": "确认发票？", "options": ["确认", "退回"]}]});
    kernel.pending(room.returned.run_id, "ask_user", {"questions": [{"prompt": "选房型？", "options": ["大床", "双床"]}]});
    await agent.poll();
    const cards = agent.snapshot().cards.filter((card) => card.type === "question");
    const invoiceCard = cards.find((card) => card.payload.items[0].prompt === "确认发票？");
    const roomCard = cards.find((card) => card.payload.items[0].prompt === "选房型？");
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.id === roomCard.bubble_id).body, "订房需要你确认");
    assert.equal(agent.snapshot().tasks.find((task) => task.title === "订房").status_line, "等你回复");

    await agent.answer(roomCard.id, [{ id: "q1", selected: ["大床"] }]);
    const roomStarts = kernel.starts.filter((item) => item.chainId === room.chainId);
    assert.equal(roomStarts.length, 1);
    assert.equal(kernel.answers.some((item) => item.runId === room.returned.run_id && item.input.callId), true);
    assert.equal(kernel.starts.filter((item) => item.chainId === invoice.chainId).length, 1);
    assert.equal(agent.snapshot().cards.find((card) => card.id === roomCard.id).status, "done");
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "user" && bubble.body.includes("大床")), false);

    kernel.answerError = new KernelRequestError(502, "unavailable", "连接中断");
    await agent.answer(invoiceCard.id, [{ id: "q1", selected: ["确认"] }]);
    const pending = agent.snapshot().cards.find((card) => card.id === invoiceCard.id);
    assert.equal(pending.status, "checking");
    assert.equal(kernel.starts.filter((item) => item.chainId === invoice.chainId).length, 1);
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(kernel.answers.some((item) => item.runId === invoice.returned.run_id && item.input.result), true);
    assert.equal(kernel.starts.filter((item) => item.chainId === room.chainId).length, 1);
    assert.equal(restarted.snapshot().cards.find((card) => card.id === invoiceCard.id).status, "done");
    assert.equal(restarted.snapshot().cards.find((card) => card.id === roomCard.id).status, "done");
    assert.deepEqual(
      restarted.snapshot().bubbles.filter((bubble) => bubble.role === "user").map((bubble) => bubble.body),
      ["两件事"],
    );
    restarted.close();
  });

  it("finishes a summary after a restart when the first attempt stopped halfway", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("汇总一下，记住我周五不在", "work");
    const frontId = kernel.starts[0].returned.run_id;
    kernel.pending(frontId, "start_task", { title: "报销", instruction: "汇总发票" });
    kernel.pending(frontId, "remember", { kind: "rule", text: "我周五不在" });
    kernel.failNextStart = true;
    await agent.poll();
    assert.equal(agent.snapshot().memory.rules, "");
    assert.equal(kernel.starts.length, 1);
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "work").turn_state, "running");
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.deepEqual(restarted.snapshot().memory.facts.map(f => f.text), ["我周五不在"]);
    assert.equal(kernel.starts.length, 2);
    assert.equal(kernel.starts[1].chainId.startsWith("task-"), true);
    assert.match(kernel.starts[1].task, /汇总发票/);
    assert.equal(restarted.snapshot().tasks.length, 1);
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "work").turn_state, "running");
    await restarted.poll();
    assert.equal(kernel.starts.length, 2);
    assert.deepEqual(restarted.snapshot().memory.facts.map(f => f.text), ["我周五不在"]);
    restarted.close();
  });

  it("holds the next message until a failed result has been applied", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下，记住我周五不在", "work");
      await agent.postMessage("接着问", "next");
      const frontId = kernel.starts[0].returned.run_id;
      kernel.pending(frontId, "start_task", { title: "报销", instruction: "汇总发票" });
      kernel.pending(frontId, "remember", { kind: "rule", text: "我周五不在" });
      kernel.failNextStart = true;
      await agent.poll();
      assert.equal(kernel.starts.length, 1);
      assert.equal(agent.snapshot().memory.rules, "");
      const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "next");
      const current = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "work");
      assert.equal(waiting.turn_state, "pending");
      assert.match(waiting.note, /这一轮结束后接着处理/);
      assert.match(current.note, /结果还没写完/);
      await agent.poll();
      kernel.complete(frontId, "我去汇总");
      await agent.poll();
      assert.equal(kernel.starts.length, 3);
      assert.equal(kernel.starts[1].chainId.startsWith("task-"), true);
      assert.match(kernel.starts[2].task, /接着问/);
      assert.equal(kernel.starts[2].context.memory.rules[0].text, "我周五不在");
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "next").turn_state, "running");
    } finally {
      agent.close();
    }
  });

  it("retries a background task with the request saved before the first send", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      kernel.loseNextStart = true;
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      const saved = JSON.parse(agent.snapshot().tasks[0].start_request);
      assert.equal(saved.task, kernel.starts[1].task);
      assert.equal(saved.executorId, "inst-a");
      assert.equal(saved.chainId, kernel.starts[1].chainId);
      assert.equal(saved.clientRequestId, kernel.starts[1].clientRequestId);
      await writeFile(join(dataDir, "rules.md"), "临时改掉的规则\n");
      await agent.switchExecutor("inst-b");
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].executorId, "inst-a");
      assert.equal(kernel.starts[1].task, saved.task);
      assert.equal(kernel.starts[1].task.includes("临时改掉的规则"), false);
      assert.equal(agent.snapshot().tasks[0].run_id, kernel.starts[1].returned.run_id);
    } finally {
      agent.close();
    }
  });

  it("waits to continue a protocol question until the result that asked is applied", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下，记住我周五不在", "work");
      const front = kernel.starts[0];
      kernel.pending(front.returned.run_id, "ask_user", { questions: [{ prompt: "要记住吗", options: ["要", "不要"] }] });
      kernel.pending(front.returned.run_id, "start_task", { title: "报销", instruction: "汇总发票" });
      kernel.pending(front.returned.run_id, "remember", { kind: "rule", text: "我周五不在" });
      kernel.failNextStart = true;
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question");
      await agent.answer(card.id, [{ id: "q1", selected: ["要"] }]);
      assert.equal(kernel.starts.length, 1);
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(agent.snapshot().memory.facts[0].text, "我周五不在");
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("retries a front turn with the request saved before the first send", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    try {
      await agent.postMessage("一", "c1");
      kernel.complete(kernel.starts[0].returned.run_id, "收到一");
      await agent.poll();
      kernel.loseNextStart = true;
      await agent.postMessage("二", "c2");
      assert.equal(kernel.starts.length, 2);
      const second = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "c2");
      assert.equal(second.turn_state, "reconciling");
      assert.equal(second.waiting_reason, "reconciling");
      assert.equal(second.note, "正在确认是否已开始");
      const saved = kernel.starts[1].task;
      await writeFile(join(dataDir, "rules.md"), "临时改掉的规则\n");
      await agent.switchExecutor("inst-b");
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(kernel.starts[1].executorId, "inst-a");
      assert.equal(kernel.starts[1].chainId, kernel.starts[0].chainId);
      assert.equal(kernel.starts[1].task, saved);
      assert.equal(kernel.starts[1].task.includes("临时改掉的规则"), false);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "c2").turn_state, "running");
    } finally {
      agent.close();
    }
  });

  it("keeps an ordinary message reconciling after an uncertain start", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.uncertainNextStart = true;
      await agent.postMessage("普通消息", "plain-uncertain");
      const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "plain-uncertain");
      assert.equal(waiting.turn_state, "reconciling");
      assert.equal(waiting.waiting_reason, "reconciling");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "user" && bubble.turn_state === "done" && bubble.client_id === "plain-uncertain"), false);
      await agent.poll();
      const linked = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "plain-uncertain");
      assert.equal(linked.turn_state, "running");
      assert.equal(kernel.starts.length, 1);
      assert.equal(kernel.starts[0].clientRequestId, `turn-${linked.id}`);
      kernel.complete(kernel.starts[0].returned.run_id, "普通回答");
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "普通回答"), true);
    } finally {
      agent.close();
    }
  });

  it("does not cancel an ordinary message after a lost start receipt", async () => {
    const { agent, kernel } = await openAgent();
    try {
      kernel.loseNextStart = true;
      await agent.postMessage("已经发出", "lost-plain");
      const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "lost-plain");
      assert.equal(waiting.turn_state, "reconciling");
      await assert.rejects(() => agent.cancelQueued(waiting.id), /已经不在等待中|已经开始/);
      const available = kernel.listExecutors.bind(kernel);
      kernel.listExecutors = async () => (await available()).filter((item) => item.id !== "inst-a");
      await agent.poll();
      const afterOffline = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "lost-plain");
      assert.notEqual(afterOffline.turn_state, "cancelled");
      assert.notEqual(afterOffline.turn_state, "pending");
      await assert.rejects(() => agent.cancelQueued(afterOffline.id), /已经不在等待中|已经开始/);
      kernel.listExecutors = available;
      await agent.poll();
      const linked = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "lost-plain");
      assert.equal(linked.turn_state, "running");
      assert.equal(kernel.starts.length, 1);
      kernel.complete(kernel.starts[0].returned.run_id, "补收回来");
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "补收回来"), true);
    } finally {
      agent.close();
    }
  });

  it("links a front run again when the process stopped after marking the message running", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("在吗", "c1");
    assert.equal(kernel.starts.length, 1);
    agent.close();
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.prepare(`DELETE FROM runs`).run();
    db.close();
    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(kernel.starts.length, 1);
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "c1").turn_state, "running");
    kernel.complete(kernel.starts[0].returned.run_id, "在的");
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body === "在的"), true);
    restarted.close();
  });

  it("keeps chatting and continues another task while one task result is stuck", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("两件事", "c1");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "订房", "instruction": "选酒店"});
      await agent.poll();
      kernel.complete(kernel.starts[0].returned.run_id, "我去处理");
      await agent.poll();
      const invoice = kernel.starts.find((item) => item.task.includes("汇总发票"));
      const room = kernel.starts.find((item) => item.task.includes("选酒店"));
      kernel.pending(invoice.returned.run_id, "start_task", {"title": "归档", "instruction": "保存"});
      kernel.failNextStart = true;
      await agent.poll();
      assert.equal(kernel.starts.some((item) => item.task.includes("后台任务「归档」：\n保存")), false);
      await agent.postMessage("另外问一句", "aside");
      assert.equal(kernel.starts.some((item) => item.task.includes("另外问一句")), true);
      kernel.pending(room.returned.run_id, "ask_user", {"questions": [{"prompt": "选房型？", "options": ["大床"]}]});
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.payload.items?.[0]?.prompt === "选房型？");
      await agent.answer(card.id, [{ id: "q1", selected: ["大床"] }]);
      const follow = kernel.starts.filter((item) => item.chainId === room.chainId);
      assert.equal(follow.length, 1);
      assert.equal(kernel.answers.some((item) => item.runId === room.returned.run_id && item.input.callId), true);
    } finally {
      agent.close();
    }
  });

  it("keeps a pending message when the app restarts on another port", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const headers = {
      "content-type": "application/json",
      "x-regenic-page-secret": "page-secret",
    };
    const firstKernel = new FakeKernel();
    const firstAgent = new PersonalAgent({
      dataDir,
      kernel: firstKernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await firstAgent.start();
    const first = await startAgentServer({
      agent: firstAgent,
      pageSecret: "page-secret",
      port: 0,
      pollMs: 60_000,
    });
    let second;
    let restarted;
    try {
      const saved = await fetch(`${first.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "还在", client_id: "c1" }),
      });
      assert.equal(saved.status, 201);
      const created = await saved.json();
      assert.equal(created.bubbles.find((bubble) => bubble.client_id === "c1").seq, 1);
      await firstAgent.poll();
      await first.close();
      firstAgent.close();
      restarted = new PersonalAgent({
        dataDir,
        kernel: new FakeKernel(),
        now: () => new Date("2026-12-16T07:00:00.000Z"),
      });
      await restarted.start();
      second = await startAgentServer({
        agent: restarted,
        pageSecret: "page-secret",
        port: 0,
        pollMs: 60_000,
      });
      assert.notEqual(new URL(first.url).port, new URL(second.url).port);
      const state = await fetch(`${second.url}/api/state`, { headers });
      assert.equal(state.status, 200);
      const body = await state.json();
      const bubble = body.bubbles.find((item) => item.client_id === "c1");
      assert.equal(bubble.body, "还在");
      assert.equal(bubble.seq, 1);
    } finally {
      await second?.close();
      restarted?.close();
    }
  });

  it("stores a whole queue in order and continues it without a missing sequence", async () => {
    const { agent, kernel } = await openAgent();
    const server = await startAgentServer({ agent, pageSecret: "page-secret", port: 0, pollMs: 60_000 });
    const headers = {
      "content-type": "application/json",
      "x-regenic-page-secret": "page-secret",
    };
    try {
      const first = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "已有", client_id: "old" }),
      });
      assert.equal(first.status, 201);
      const queued = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          messages: [
            { text: "已有", client_id: "old" },
            { text: "第二条", client_id: "b" },
            { text: "第三条", client_id: "c" },
          ],
        }),
      });
      assert.equal(queued.status, 201);
      const saved = await queued.json();
      const users = saved.bubbles.filter((bubble) => bubble.role === "user");
      assert.deepEqual(users.map((bubble) => [bubble.body, bubble.seq]), [
        ["已有", 1],
        ["第二条", 2],
        ["第三条", 3],
      ]);
      assert.equal(users.some((bubble) => bubble.note === "等更早发出的消息"), false);
      await agent.poll();
      assert.match(kernel.starts[0].task, /已有/);
      kernel.complete(kernel.starts[0].returned.run_id, "好");
      await agent.poll();
      assert.match(kernel.starts[1].task, /第二条/);
      kernel.complete(kernel.starts[1].returned.run_id, "好");
      await agent.poll();
      assert.match(kernel.starts[2].task, /第三条/);
    } finally {
      await server.close();
      agent.close();
    }
  });

  it("keeps a message that was only on disk when the app process starts again", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    agent.close();
    await writeFile(
      join(dataDir, "outgoing.jsonl"),
      `${JSON.stringify({ client_id: "c1", text: "还在" })}\n`,
    );
    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    try {
      const saved = restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "c1");
      assert.equal(saved.body, "还在");
      assert.equal(saved.seq, 1);
    } finally {
      restarted.close();
    }
  });

  it("restores the whole batch when a later message cannot be saved", async () => {
    const { agent, dataDir } = await openAgent();
    const original = agent.store.insertBubble.bind(agent.store);
    let calls = 0;
    agent.store.insertBubble = (row) => {
      calls += 1;
      if (calls === 2) throw new Error("disk full");
      original(row);
    };
    try {
      await assert.rejects(
        () => agent.acceptMessages([
          { text: "一", clientId: "a" },
          { text: "二", clientId: "b" },
        ]),
        /disk full/,
      );
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "user"), false);
      assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["一", "二"]);
      agent.store.insertBubble = original;
      await agent.poll();
      const users = agent.snapshot().bubbles.filter((bubble) => bubble.role === "user");
      assert.deepEqual(users.map((bubble) => [bubble.body, bubble.seq]), [
        ["一", 1],
        ["二", 2],
      ]);
    } finally {
      agent.store.insertBubble = original;
      agent.close();
    }
  });

  it("keeps already saved messages when a queue cleanup stops before the replacement", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-outbox-"));
    rememberOutgoing(dataDir, [
      { clientId: "a", text: "已入库" },
      { clientId: "b", text: "还在队列" },
    ]);
    assert.throws(
      () => dropStoredOutgoing(dataDir, (clientId) => clientId === "a", () => {
        throw new Error("crash");
      }),
      /crash/,
    );
    assert.match(readFileSync(join(dataDir, "outgoing.jsonl"), "utf8"), /还在队列/);
    assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["已入库", "还在队列"]);
    dropStoredOutgoing(dataDir, (clientId) => clientId === "a");
    assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["还在队列"]);
  });

  it("leaves the queue lock in place while its owner is still alive", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    rememberOutgoing(dataDir, [{ clientId: "keep", text: "还在" }]);
    const lock = join(dataDir, "outgoing.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), `${process.pid}\n`);
    assert.throws(
      () => rememberOutgoing(dataDir, [{ clientId: "new", text: "新的" }]),
      /队列正在被写入/,
    );
    assert.equal(existsSync(lock), true);
    assert.equal(readFileSync(join(dataDir, "outgoing.jsonl"), "utf8").includes("新的"), false);
  });

  it("keeps the queue lock while its owner file has not received a pid", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    const hold = join(dataDir, "hold");
    const child = spawn(process.execPath, ["-e", `
      const { rememberOutgoing } = require(process.env.OUTBOX);
      const fs = require("node:fs");
      rememberOutgoing(process.env.DATA_DIR, [{ clientId: "hold", text: "持有" }], () => {
        fs.writeFileSync(process.env.HOLD, "1");
        while (fs.existsSync(process.env.HOLD)) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
      });
    `], {
      env: { ...process.env, OUTBOX: require.resolve("../dist/outbox"), DATA_DIR: dataDir, HOLD: hold },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    try {
      for (let i = 0; i < 100 && !existsSync(hold); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(existsSync(hold), true, stderr);
      assert.equal(readFileSync(join(dataDir, "outgoing.lock", "owner"), "utf8").trim(), "");
      assert.throws(
        () => rememberOutgoing(dataDir, [{ clientId: "new", text: "新的" }]),
        /队列正在被写入/,
      );
      assert.equal(existsSync(join(dataDir, "outgoing.lock")), true);
      assert.equal(readFileSync(join(dataDir, "outgoing.lock", "owner"), "utf8").trim(), "");
      const queued = existsSync(join(dataDir, "outgoing.jsonl"))
        ? readFileSync(join(dataDir, "outgoing.jsonl"), "utf8")
        : "";
      assert.equal(queued.includes("新的"), false);
    } finally {
      if (existsSync(hold)) rmSync(hold);
    }
    const exit = await new Promise((resolve) => child.once("exit", resolve));
    assert.equal(exit, 0, stderr);
    const saved = readFileSync(join(dataDir, "outgoing.jsonl"), "utf8");
    assert.match(saved, /持有/);
    assert.equal(saved.includes("新的"), false);
  });

  it("takes a queue lock whose empty owner file has been left behind", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    const lock = join(dataDir, "outgoing.lock");
    mkdirSync(lock);
    const owner = join(lock, "owner");
    writeFileSync(owner, "");
    const old = new Date(Date.now() - 10_000);
    utimesSync(owner, old, old);
    rememberOutgoing(dataDir, [{ clientId: "c1", text: "补上" }]);
    assert.equal(existsSync(lock), false);
    assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["补上"]);
  });

  it("takes the queue lock after its owner has exited", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-lock-"));
    const lock = join(dataDir, "outgoing.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), "2147483646\n");
    rememberOutgoing(dataDir, [{ clientId: "c1", text: "补上" }]);
    assert.equal(existsSync(lock), false);
    assert.deepEqual(readOutgoing(dataDir).map((item) => item.text), ["补上"]);
  });

  browserIt("keeps the second message when the page leaves before the first submit returns", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const stored = [];
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: stored.map((item, index) => ({
            id: item.client_id,
            role: "user",
            kind: "text",
            body: item.text,
            client_id: item.client_id,
            seq: index + 1,
            task_id: null,
            turn_state: "pending",
            note: null,
          })),
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          const messages = Array.isArray(parsed.messages) ? parsed.messages : [parsed];
          for (const item of messages) {
            if (!stored.some((saved) => saved.client_id === item.client_id)) stored.push(item);
          }
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const pagePort = pageServer.address().port;
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${pagePort}/`);
      await waitForComposer(chrome);
      await chrome.evaluate(`(() => {
        const draft = document.querySelector("#draft");
        const form = document.querySelector("#composer");
        draft.value = "第一条";
        document.querySelector("#draft").dispatchEvent(new Event("input", { bubbles: true }));
        form.requestSubmit();
        draft.value = "第二条";
        document.querySelector("#draft").dispatchEvent(new Event("input", { bubbles: true }));
        form.requestSubmit();
        return document.querySelector("#chat").innerText;
      })()`);
      for (let i = 0; i < 50 && stored.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(stored.map((item) => item.text), ["第一条", "第二条"]);
      await chrome.navigate("about:blank");
    } finally {
      if (chrome) await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  browserIt("sends a failed message again when the page leaves", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const requests = [];
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: [],
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          const messages = Array.isArray(parsed.messages) ? parsed.messages : [parsed];
          requests.push(messages.map((item) => item.text));
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const pagePort = pageServer.address().port;
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${pagePort}/`);
      await waitForComposer(chrome);
      await chrome.evaluate(`(() => {
        const draft = document.querySelector("#draft");
        draft.value = "还没发出去";
        document.querySelector("#draft").dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const retry = [...document.querySelectorAll("button")].some((button) => button.textContent === "发送失败，重试");
          if (retry) resolve("retry");
          else if (Date.now() - started > 8000) reject(new Error(document.body.innerText));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      assert.deepEqual(requests, [["还没发出去"]]);
      await chrome.navigate("about:blank");
      for (let i = 0; i < 50 && requests.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(requests[1], ["还没发出去"]);
    } finally {
      if (chrome) await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  browserIt("holds a later message until the failed one is sent again", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const requests = [];
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: [],
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          const messages = Array.isArray(parsed.messages) ? parsed.messages : [parsed];
          requests.push(messages.map((item) => item.text));
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${pageServer.address().port}/`);
      await waitForComposer(chrome);
      await chrome.evaluate(`(() => {
        document.querySelector("#draft").value = "先";
        document.querySelector("#draft").dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const retry = [...document.querySelectorAll("button")].some((button) => button.textContent === "发送失败，重试");
          if (retry) resolve("retry");
          else if (Date.now() - started > 8000) reject(new Error(document.body.innerText));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await chrome.evaluate(`(() => {
        document.querySelector("#draft").value = "后";
        document.querySelector("#draft").dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const text = document.querySelector("#chat").innerText;
          if (text.includes("排队中")) resolve(text);
          else if (Date.now() - started > 8000) reject(new Error(text));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.deepEqual(requests, [["先"]]);
      await chrome.evaluate(`(() => {
        const retry = [...document.querySelectorAll("button")].find((button) => button.textContent === "发送失败，重试");
        retry.click();
        return "retried";
      })()`);
      for (let i = 0; i < 50 && requests.length < 2; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(requests[1], ["先", "后"]);
    } finally {
      if (chrome) await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  browserIt("shows a message as handed to the app only after the durable save accepts it", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const saved = [];
    const posted = [];
    let releaseSave = () => {};
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: [],
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && (req.url === "/api/outbox" || req.url === "/api/messages")) {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          if (req.url === "/api/outbox") {
            saved.push(parsed);
            releaseSave = () => {
              if (!res.writableEnded) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end("{}");
              }
            };
            return;
          }
          posted.push(parsed);
          res.writeHead(500, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${pageServer.address().port}/`);
      await waitForComposer(chrome);
      await chrome.evaluate(`(() => {
        window.regenic = {
          rememberOutgoing(entries) {
            return fetch("/api/outbox", {
              method: "POST",
              keepalive: true,
              headers: { "content-type": "application/json" },
              body: JSON.stringify(entries),
            }).then((response) => { if (!response.ok) throw new Error("outbox"); });
          },
        };
        document.querySelector("#draft").value = "留下";
        document.querySelector("#draft").dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      for (let i = 0; i < 50 && saved.length < 1; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const waiting = await chrome.evaluate(`document.querySelector("#chat").innerText`);
      assert.match(waiting, /发送中/);
      assert.equal(waiting.includes("已发送"), false);
      assert.equal(posted.length, 0);
      releaseSave();
      const handed = await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const text = document.querySelector("#chat").innerText;
          const retry = [...document.querySelectorAll("button")].some((button) => button.textContent === "发送失败，重试");
          if (text.includes("已发送") && !retry) resolve(text);
          else if (Date.now() - started > 8000) reject(new Error(text));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      assert.match(handed, /留下/);
      assert.deepEqual(saved[0].map((item) => item.text), ["留下"]);
      for (let i = 0; i < 50 && posted.length < 1; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(posted.length, 1);
      await chrome.navigate("about:blank");
      assert.deepEqual(saved[0].map((item) => item.text), ["留下"]);
    } finally {
      releaseSave();
      if (chrome) await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  browserIt("posts a message when the host cannot store the outgoing journal", async () => {
    const { createServer } = require("node:http");
    const { agentPageHtml } = require("../dist/page");
    const posted = [];
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: null,
          executors: [],
          bubbles: [],
          tasks: [],
          cards: [],
          memory: { about: "", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          posted.push(Array.isArray(parsed.messages) ? parsed.messages : [parsed]);
          res.writeHead(201, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${pageServer.address().port}/`);
      await waitForComposer(chrome);
      await chrome.evaluate(`(() => {
        window.regenic = {
          rememberOutgoing() {
            return Promise.reject(new Error("没有可以保存消息的应用目录"));
          },
        };
        document.querySelector("#draft").value = "你能做什么";
        document.querySelector("#draft").dispatchEvent(new Event("input", { bubbles: true }));
        document.querySelector("#composer").requestSubmit();
        return "sent";
      })()`);
      const handed = await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const text = document.querySelector("#chat").innerText;
          const retry = [...document.querySelectorAll("button")].some((button) => button.textContent === "发送失败，重试");
          if (text.includes("已发送") && !retry) resolve(text);
          else if (Date.now() - started > 8000) reject(new Error(text));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      assert.match(handed, /你能做什么/);
      assert.equal(posted.length, 1);
      assert.deepEqual(posted[0].map((item) => item.text), ["你能做什么"]);
    } finally {
      if (chrome) await chrome.close();
      pageServer.closeAllConnections();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("stores a second message while the first turn is still starting", async () => {
    const { agent, kernel } = await openAgent();
    const server = await startAgentServer({ agent, pageSecret: "page-secret", port: 0, pollMs: 60_000 });
    let release;
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    try {
      const headers = {
        "content-type": "application/json",
        "x-regenic-page-secret": "page-secret",
      };
      const first = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "一", client_id: "a" }),
      });
      assert.equal(first.status, 201);
      for (let i = 0; i < 50 && !kernel.holdStarted; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(kernel.holdStarted, true);
      const second = await fetch(`${server.url}/api/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "二", client_id: "b" }),
      });
      assert.equal(second.status, 201);
      const saved = await second.json();
      assert.deepEqual(saved.bubbles.filter((bubble) => bubble.role === "user").map((bubble) => bubble.body), ["一", "二"]);
      assert.equal(kernel.starts.length, 0);
      release();
      await agent.poll();
      assert.equal(kernel.starts.length, 1);
      assert.match(kernel.starts[0].task, /一/);
    } finally {
      release();
      await server.close();
      agent.close();
    }
  });

  it("continues a foreground protocol question on the same chain", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("现在呢", "front-ask");
      const front = kernel.starts[0];
      kernel.pending(front.returned.run_id, "ask_user", {"questions": [{"prompt": "现在继续吗？"}]});
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question");
      assert.equal(card.payload.items[0].custom, true);
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.id === card.bubble_id).body, "现在继续吗？");
      await agent.answer(card.id, [{ id: "q1", selected: [], custom: "继续" }]);
      assert.equal(kernel.starts.length, 1);
      assert.equal(kernel.answers.some((item) => item.runId === front.returned.run_id && item.input.callId), true);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.role === "user" && bubble.body === "继续"), false);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("rejects cancel once a send has started, and checks again when the result is lost", async () => {
    const { agent, kernel } = await openAgent();
    const send = await openSend(agent, kernel);
    const hold = holdKernel(kernel, "send");
    const pending = agent.confirmSend(send.id);
    try {
      await hold.ready();
      assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "submitting");
      await agent.cancelSend(send.id);
      await agent.confirmSend(send.id);
      assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "submitting");
      assert.equal(kernel.replies.length, 0);
      await agent.acceptMessage("先记下来", "aside");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "先记下来"), true);
      hold.release();
      await pending;
      assert.equal(kernel.replies.length, 1);
      assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "done");
      await agent.poll();
    } finally {
      hold.release();
      agent.close();
    }

    const again = await openAgent();
    const lost = await openSend(again.agent, again.kernel);
    again.kernel.loseNextSend = true;
    await again.agent.confirmSend(lost.id);
    assert.equal(again.agent.snapshot().cards.find((card) => card.id === lost.id).status, "checking");
    assert.equal(again.agent.snapshot().bubbles.some((bubble) => bubble.body.includes("发送失败")), false);
    await again.agent.cancelSend(lost.id);
    assert.equal(again.agent.snapshot().cards.find((card) => card.id === lost.id).status, "checking");
    again.agent.close();
    const restarted = new PersonalAgent({
      dataDir: again.dataDir,
      kernel: again.kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(restarted.snapshot().cards.find((card) => card.id === lost.id).status, "done");
    assert.equal(again.kernel.replies.length, 1);
    restarted.close();
  });

  it("keeps an uncertain send unconfirmed instead of offering another send", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const send = await openSend(agent, kernel);
      kernel.failNextSend = new KernelRequestError(409, "send_uncertain", "Delivery is in progress or its outcome is unknown");
      await agent.confirmSend(send.id);
      const card = agent.snapshot().cards.find((item) => item.id === send.id);
      assert.equal(card.status, "checking");
      assert.equal(card.payload.review, true);
      assert.match(card.payload.notice, /结果还没确认/);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("发送失败")), false);
      await agent.cancelSend(send.id);
      await agent.poll();
      assert.equal(agent.snapshot().cards.find((item) => item.id === send.id).status, "checking");
      assert.equal(kernel.replies.length, 0);
    } finally {
      agent.close();
    }
  });

  it("shows a failed send when the channel rejects it", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const send = await openSend(agent, kernel);
      kernel.failNextSend = new KernelRequestError(400, "invalid_reply", "发送内容无效");
      await agent.confirmSend(send.id);
      assert.equal(agent.snapshot().cards.find((card) => card.id === send.id).status, "failed");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body.includes("发送失败")), true);
      assert.equal(kernel.replies.length, 0);
    } finally {
      agent.close();
    }
  });

  it("ignores a second answer while the first is still being submitted", async () => {
    const { agent, kernel } = await openAgent();
    const hold = holdKernel(kernel, "answer");
    try {
      await agent.postMessage("还有一个问题", "ask");
      const run = kernel.runs.get(kernel.starts[0].returned.run_id);
      run.status = "waiting_human";
      run.questions = [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
      }];
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      const pending = agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      await hold.ready();
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, 0);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "submitting");
      await agent.acceptMessage("另外问一句", "aside");
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "另外问一句"), true);
      hold.release();
      await pending;
      assert.equal(kernel.answers.length, 1);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      await agent.poll();
    } finally {
      hold.release();
      agent.close();
    }
  });

  it("ignores a second stop while the first stop is still in flight", async () => {
    const { agent, kernel } = await openAgent();
    const hold = holdKernel(kernel, "stop");
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "汇总发票", "instruction": "读报销"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "汇总发票");
      const pending = agent.stopTask(task.id);
      await hold.ready();
      await agent.stopTask(task.id);
      await agent.acceptMessage("另外问一句", "aside");
      assert.equal(kernel.stops.length, 0);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "另外问一句"), true);
      hold.release();
      await pending;
      assert.equal(kernel.stops.length, 1);
      assert.equal(kernel.runs.get(task.run_id).status, "cancelled");
      await agent.poll();
    } finally {
      hold.release();
      agent.close();
    }
  });

  it("stops a running task and retires its question", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.setQuestions(task.run_id, [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
      }]);
      kernel.runs.get(task.run_id).status = "waiting_human";
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      await agent.stopTask(task.id);
      const stopped = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(stopped.status_line, "本地已停止，远端可能还在收尾");
      assert.equal(stopped.status, "stopped");
      const retired = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(retired.status, "expired");
      assert.match(retired.payload.notice, /任务已停止/);
      await agent.poll();
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "expired");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.filter((item) => item.input.questionId).length, 0);
    } finally {
      agent.close();
    }
  });

  it("says the stop was requested when the executor can cancel", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.switchExecutor("inst-b");
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      await agent.stopTask(task.id);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status_line, "已请求停止");
      assert.equal(kernel.runs.get(task.run_id).remote_stop, "requested");
    } finally {
      agent.close();
    }
  });

  it("keeps checking an answer that was already submitted when the task stops", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.setQuestions(task.run_id, [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
      }]);
      kernel.runs.get(task.run_id).status = "waiting_human";
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      kernel.answerError = new KernelRequestError(502, "unavailable", "连接中断");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "checking");
      const starts = kernel.starts.length;
      await agent.stopTask(task.id);
      const stopped = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(stopped.status, "checking");
      kernel.answerReceipt = { status: "accepted" };
      await agent.poll();
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
      assert.equal(kernel.starts.length, starts);
    } finally {
      agent.close();
    }
  });

  it("shows the final result after a stop that was still running", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.leaveStopRunning = true;
      await agent.stopTask(task.id);
      const stopping = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(stopping.status, "stopping");
      assert.equal(stopping.status_line, "已请求停止");
      kernel.runs.get(task.run_id).status = "cancelled";
      await agent.poll();
      const finished = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(finished.status, "stopped");
      assert.equal(finished.status_line, "已停止");
    } finally {
      agent.close();
    }
  });

  it("drops a finished result that arrives while the stop is still returning", async () => {
    const { agent, kernel } = await openAgent();
    const hold = holdKernel(kernel, "stop");
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      const pending = agent.stopTask(task.id);
      await hold.ready();
      kernel.complete(task.run_id, [
        "SAY",
        "汇总好了",
        "ASK",
        "要发吗",
        "- 发",
        "SEND demo:room",
        "发给财务",
        "REMEMBER log",
        "发票已汇总",
      ].join("\n"));
      await agent.poll();
      hold.release();
      await pending;
      await agent.poll();
      const bodies = agent.snapshot().bubbles.map((bubble) => bubble.body);
      assert.equal(bodies.some((body) => body.includes("汇总好了")), false);
      assert.equal(bodies.some((body) => body.includes("要发吗")), false);
      assert.equal(bodies.some((body) => body.includes("已记住")), false);
      assert.equal(agent.snapshot().cards.some((card) => card.type === "send" || card.type === "question"), false);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status, "stopped");
    } finally {
      hold.release();
      agent.close();
    }
  });

  it("does not start a task again after it was stopped while the start was still returning", async () => {
    const { agent, kernel } = await openAgent();
    let release = () => {};
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      kernel.holdStart = new Promise((resolve) => { release = resolve; });
      const pending = agent.poll();
      for (let i = 0; i < 50 && !kernel.holdStarted; i += 1) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(kernel.holdStarted, true);
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      assert.equal(task.run_id, null);
      await agent.stopTask(task.id);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status, "stopped");
      release();
      await pending;
      const settled = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(settled.status, "stopped");
      assert.equal(kernel.stops.length, 1);
      assert.equal(kernel.stops[0], settled.run_id);
      assert.equal(kernel.starts.length, 2);
      await agent.poll();
      assert.equal(kernel.starts.length, 2);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status, "stopped");
    } finally {
      release();
      agent.close();
    }
  });

  it("does not continue a task that was stopped while the next turn was starting", async () => {
    const { agent, kernel } = await openAgent();
    let release = () => {};
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.pending(task.run_id, "ask_user", {"questions": [{"prompt": "要继续吗", "options": ["要"]}]});
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.type === "question");
      const hold = holdKernel(kernel, "answer");
      const pending = agent.answer(card.id, [{ id: "q1", selected: ["要"] }]);
      await hold.ready();
      const starts = kernel.starts.length;
      await agent.stopTask(task.id);
      hold.release();
      await pending;
      const settled = agent.snapshot().tasks.find((item) => item.id === task.id);
      assert.equal(settled.status, "stopped");
      assert.equal(kernel.stops.at(-1), settled.run_id);
      const settledCard = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(settledCard.status, "done");
      assert.match(settledCard.payload.notice ?? "", /不再继续/);
      await agent.poll();
      assert.equal(kernel.starts.length, starts);
      assert.equal(agent.snapshot().tasks.find((item) => item.id === task.id).status, "stopped");
    } finally {
      release();
      agent.close();
    }
  });

  it("stops showing a received answer as still continuing after the task stops", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.pending(task.run_id, "ask_user", {"questions": [{"prompt": "要继续吗", "options": ["要"]}]});
      await agent.poll();
      kernel.answerError = new KernelRequestError(502, "unavailable", "连接中断");
      const card = agent.snapshot().cards.find((item) => item.type === "question");
      const starts = kernel.starts.length;
      await agent.answer(card.id, [{ id: "q1", selected: ["要"] }]);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "checking");
      await agent.stopTask(task.id);
      await agent.poll();
      const settled = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(settled.status, "checking");
      assert.equal(kernel.starts.length, starts);
    } finally {
      agent.close();
    }
  });

  it("does not reopen a rejected answer after the task has stopped", async () => {
    const { agent, kernel } = await openAgent();
    try {
      await agent.postMessage("汇总一下", "work");
      kernel.pending(kernel.starts[0].returned.run_id, "start_task", {"title": "报销", "instruction": "汇总发票"});
      await agent.poll();
      const task = agent.snapshot().tasks.find((item) => item.title === "报销");
      kernel.setQuestions(task.run_id, [{
        question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
        prompt: "金额对吗？",
        options: ["对"],
        items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
      }]);
      kernel.runs.get(task.run_id).status = "waiting_human";
      await agent.poll();
      const card = agent.snapshot().cards.find((item) => item.question_id);
      kernel.answerError = new KernelRequestError(502, "unavailable", "连接中断");
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      await agent.stopTask(task.id);
      kernel.answerReceipt = { status: "rejected" };
      await agent.poll();
      const retired = agent.snapshot().cards.find((item) => item.id === card.id);
      assert.equal(retired.status, "expired");
      assert.match(retired.payload.notice, /不用再答/);
      const answers = kernel.answers.length;
      await agent.answer(card.id, [{ id: "q", selected: ["对"] }]);
      assert.equal(kernel.answers.length, answers);
    } finally {
      agent.close();
    }
  });

  it("keeps an in-flight turn on the executor it already started with", async () => {
    const { agent, kernel } = await openAgent();
    let release = () => {};
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    try {
      const pending = agent.postMessage("先说", "a");
      for (let i = 0; i < 50 && !kernel.holdStarted; i += 1) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(kernel.holdStarted, true);
      await agent.switchExecutor("inst-b");
      assert.equal(agent.snapshot().executor_id, "inst-b");
      release();
      await pending;
      assert.equal(kernel.starts[0].executorId, "inst-a");
      kernel.complete(kernel.starts[0].returned.run_id, "好");
      await agent.poll();
      await agent.postMessage("再说", "b");
      assert.equal(kernel.starts.at(-1).executorId, "inst-b");
      assert.match(kernel.starts.at(-1).task, /再说/);
    } finally {
      release();
      agent.close();
    }
  });

  it("stores a message while executors are loading and then uses the one that was chosen", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    const hold = holdKernel(kernel, "list");
    try {
      const pending = agent.switchExecutor("inst-b");
      await hold.ready();
      await agent.acceptMessage("插一句", "early");
      assert.equal(kernel.starts.length, 0);
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "插一句"), true);
      hold.release();
      await pending;
      await agent.poll();
      assert.equal(agent.snapshot().executor_id, "inst-b");
      assert.equal(kernel.starts[0].executorId, "inst-b");
      assert.match(kernel.starts[0].task, /插一句/);
    } finally {
      hold.release();
      agent.close();
    }
  });

  it("offers starter suggestions from a recent conversation, once", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.threads = [{ title: "财务群" }];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      timeZone: "Asia/Shanghai",
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    try {
      await agent.start();
      const welcome = agent.snapshot().bubbles.find((bubble) => bubble.id === "welcome");
      assert.match(welcome.body, /我是助手/);
      assert.match(welcome.body, /Asia\/Shanghai/);
      const card = agent.snapshot().cards.find((item) => item.type === "starter");
      assert.equal(card.status, "open");
      assert.deepEqual(card.payload.suggestions, [
        "看看「财务群」最近在说什么",
        "记住我的时区和工作时间",
        "有要发出去的消息，先给我确认",
      ]);
      assert.match(readFileSync(join(dataDir, "about.md"), "utf8"), /时区：Asia\/Shanghai/);
      await agent.poll();
      assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === "welcome").length, 1);
      await agent.dismissStarter(card.id);
      assert.equal(agent.snapshot().cards.find((item) => item.id === card.id).status, "done");
    } finally {
      agent.close();
    }
  });

  it("says how to install an executor when none can chat", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
    const kernel = new FakeKernel();
    kernel.listExecutors = async () => [];
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      timeZone: "Asia/Shanghai",
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    try {
      await agent.start();
      const welcome = agent.snapshot().bubbles.find((bubble) => bubble.id === "welcome");
      assert.match(welcome.body, /去应用里装一个 Agent/);
      assert.equal(agent.snapshot().cards.find((item) => item.type === "starter").payload.suggestions[0], "看看今天哪些会话在等你");
    } finally {
      agent.close();
    }
  });

  browserIt("creates a group from the composer and delivers only its synthesis", () => exerciseGroup(false));
  browserIt("reviews and edits a proposed group in chat before any workers start", () => exerciseGroup(true));

  browserIt("opens another conversation from the work center, steers and reroutes one step", () => exerciseGroup(false,true));

  async function exerciseGroup(automatic, centerTest=false) {
    const kernel = new FakeKernel();
    const agent = new PersonalAgent({ kernel, dataDir: await mkdtemp(join(tmpdir(), "group-ui-")) });
    await agent.start();
    const server = await startAgentServer({ agent, pageSecret: "test", pollMs: 60000 });
    const page = require("node:http").createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const result = await fetch(server.url + req.url, {
        method: req.method, headers: { "x-regenic-page-secret": "test" }, body: raw || undefined,
      });
      res.writeHead(result.status, { "content-type": result.headers.get("content-type") });
      res.end(await result.text());
    });
    await new Promise(resolve => page.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${page.address().port}/`);
      const wait = async check => {
        for (let i = 0; i < 80; i++) {
          if (await check()) return;
          await new Promise(resolve => setTimeout(resolve, 75));
        }
        assert.fail(await chrome.evaluate("document.body.innerText"));
      };
      await wait(() => chrome.evaluate("!!document.querySelector('#executor option')"));
      if (centerTest) {
        const create = (id, goal) => agent.createGroup({
          conversation_id:id, client_request_id:id, executor_id:"inst-a", goal,
          steps:[{executor_id:"inst-b",instruction:"核查版本记录"},{executor_id:"inst-a",instruction:"按影响范围分类"}]
        });
        const first = await create("c-other","复盘本周发布情况");
        const second = await create("c-next","整理产品反馈");
        await agent.poll();
        await wait(() => kernel.starts.length === 2);
        const row = id => '.wc-entry[data-group="'+id+'"]';
        const click = selector => chrome.evaluate('document.querySelector('+JSON.stringify(selector)+').click()');
        const exists = selector => chrome.evaluate('!!document.querySelector('+JSON.stringify(selector)+')');
        await click("#wc-open");
        await wait(() => exists(row(second)));
        await click("#wc-stats summary");
        await wait(() => chrome.evaluate("document.querySelector('#wc-metrics').textContent.includes('累计确认 2 组')"));
        await click('[data-filter=active]');
        await chrome.evaluate("document.querySelector('#wc-search').value='发布';document.querySelector('#wc-search').dispatchEvent(new Event('input'))");
        assert.equal(await exists(row(second)),false);
        await click(row(first));
        await wait(() => exists('[data-op=steer]'));
        await click('[data-op=steer]');
        await chrome.evaluate("document.querySelector('#control-form textarea').value='补充版本号';document.querySelector('#control-form').requestSubmit()");
        await wait(() => kernel.inputs.length === 1);
        assert.equal(kernel.inputs[0].runId,kernel.starts[0].returned.run_id);
        await wait(async () => !await exists('#control-dialog[open]'));
        await click("#wc-open");
        await chrome.evaluate("document.querySelector('#wc-search').value='';document.querySelector('#wc-search').dispatchEvent(new Event('input'))");
        await click(row(second));
        await wait(() => exists('[data-group-id="'+second+'"] [data-op=reroute]'));
        await click('[data-op=reroute]');
        await chrome.evaluate("document.querySelector('#control-form select').value='inst-a';document.querySelector('#control-form textarea').value='核查用户反馈';document.querySelector('#control-form').requestSubmit()");
        const step = () => agent.snapshot().task_groups.find(g=>g.id===second).steps[0];
        await wait(() => step().attempt === 2);
        assert.equal(step().executor_id,"inst-a");
        assert.equal(step().instruction,"核查用户反馈");
        assert.equal(kernel.starts.length,2);
        return;
      }
      if (automatic) {
        await chrome.evaluate(`(() => {
          const draft = document.querySelector('#draft');
          draft.value = '请并行核查版本和反馈';
          draft.dispatchEvent(new Event('input', {bubbles:true}));
          document.querySelector('#composer').requestSubmit();
        })()`);
        await wait(() => kernel.starts.length === 1);
        kernel.pending(kernel.starts[0].returned.run_id, "start_task_group", {
          goal:"复盘报告", steps:[{instruction:"核查版本"},{instruction:"核查反馈"}]
        });
        await agent.poll();
        await wait(() => chrome.evaluate("!!document.querySelector('.plan [data-op=edit]')"));
        assert.equal(kernel.starts.length,1);
        await chrome.evaluate(`(() => {
          document.querySelector('.plan [data-op=edit]').click();
          const fields = document.querySelectorAll('#group-form textarea');
          if(fields[0].value !== '复盘报告' || fields[1].value !== '核查版本') throw Error("plan missing");
          fields[1].value = '核查正式版本';
          document.querySelector('#group-form').requestSubmit();
        })()`);
      } else {
        await chrome.evaluate(`(() => {
          document.querySelector('#group-open').click();
          const fields = document.querySelectorAll('#group-form textarea');
          document.querySelector('#group-form [name=acceptance]').value='只列三项'; fields[0].value='两步总结'; fields[1].value='第一步'; fields[2].value='第二步';
          document.querySelector('#group-form').requestSubmit();
        })()`);
      }
      const base = automatic ? 1 : 0;
      await wait(() => kernel.starts.length === base+2);
      if (automatic) assert.match(kernel.starts[1].task,/核查正式版本/);
      else for (const req of kernel.starts) assert.match(req.task,/交付要求：只列三项/);
      await wait(() => chrome.evaluate("!!document.querySelector('.group-card [data-fold]')"));
      await chrome.evaluate("document.querySelector('[data-fold]').click()");
      assert.equal(await chrome.evaluate("document.querySelector('.group-rows').hidden"),true);
      assert.deepEqual(await chrome.evaluate(`(() => {
        document.querySelector('[data-op=revise_goal]').click();
        const form=document.querySelector('#goal-form');
        form.elements.goal.value += '。第2步要求重新计算';
        form.elements.goal.dispatchEvent(new Event('input'));
        const choices=Array.from(form.querySelectorAll('input'),box=>box.checked);
        document.querySelector('#goal-close').click();
        return choices;
      })()`),[false,true]);
      assert.equal(kernel.starts.length,base+2);
      kernel.complete(kernel.starts[base].returned.run_id, "worker-a");
      kernel.complete(kernel.starts[base+1].returned.run_id, "worker-b");
      await agent.poll();
      await wait(() => kernel.starts.length === base+3);
      kernel.complete(kernel.starts[base+2].returned.run_id, "一份完整报告");
      await agent.poll();
      await wait(() => chrome.evaluate("document.body.innerText.includes('一份完整报告')"));
      assert.equal(await chrome.evaluate("document.querySelector('.group-rows').hidden"),true);
      await chrome.evaluate("document.querySelector('[data-fold]').click()");
      assert.ok(await chrome.evaluate("document.querySelectorAll('[data-progress^=attempts-]').length>=3"));
      assert.equal(await chrome.evaluate("document.body.innerText.includes('worker-a')"), false);
      await chrome.evaluate("document.querySelector('[data-op=source]').click()");
      assert.ok(await chrome.evaluate("document.body.innerText.includes('worker-a')"));
      await chrome.evaluate(`(() => {
        document.querySelector('[data-op=revise_goal]').click();
        const form=document.querySelector('#goal-form');
        form.elements.goal.value='调整交付';
        form.querySelector('input').click();
        form.querySelector('#impact textarea').value='仅重做首步';
        form.requestSubmit();
      })()`);
      await wait(()=>kernel.starts.length===base+4);
      assert.match(kernel.starts[base+3].task,/仅重做首步/);
      kernel.complete(kernel.starts[base+3].returned.run_id,"worker-a2");
      await agent.poll();
      await wait(()=>kernel.starts.length===base+5);
      assert.match(kernel.starts[base+4].task,/worker-a2.*worker-b/s);
      kernel.complete(kernel.starts[base+4].returned.run_id,"第二版报告");
      await agent.poll();
      await wait(()=>chrome.evaluate("document.body.innerText.includes('第二版报告') && document.body.innerText.includes('历史交付')"));
      await chrome.evaluate(`(() => {
        document.querySelector('[data-op=revise_goal]').click();
        const goal=document.querySelector('#goal-form [name=goal]');
        goal.value='另按新的核算方法复算';
        goal.dispatchEvent(new Event('input'));
        document.querySelector('#ask-primary').click();
      })()`);
      await wait(()=>kernel.starts.length===base+6);
      kernel.complete(kernel.starts[base+5].returned.run_id,'{"affected":["step2"],"reason":"调整第二项"}');
      await agent.poll();
      await wait(()=>chrome.evaluate("document.querySelector('#impact-note').textContent.includes('调整第二项')"));
      assert.deepEqual(await chrome.evaluate("Array.from(document.querySelectorAll('#impact input'),v=>v.checked)"),[false,true]);
      assert.equal(kernel.starts.length,base+6);
      await chrome.evaluate("document.querySelector('#suggest-again').click()");
      assert.ok(await chrome.evaluate("document.querySelector('#impact-note').textContent.includes('本地规则')"));
    } finally {
      await chrome?.close();
      page.closeAllConnections();
      page.close();
      await server.close();
      agent.close();
    }
  }

  browserIt("sends a starter suggestion through the same outgoing queue", async () => {
    const { createServer } = require("node:http");
    const stored = [];
    const dismissed = [];
    const suggestions = ["看看「财务群」最近在说什么", "记住我的时区和工作时间", "有要发出去的消息，先给我确认"];
    const pageServer = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/" || req.url === "")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(agentPageHtml());
        return;
      }
      if (req.method === "GET" && req.url === "/api/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          executor_id: "inst-a",
          executors: [{ id: "inst-a", label: "DSH", interactive: true }],
          bubbles: [{
            id: "welcome",
            role: "agent",
            kind: "card",
            body: "我是助手。",
            client_id: null,
            task_id: null,
            turn_state: "done",
            note: null,
          }, ...stored.map((item) => ({
            id: item.client_id,
            role: "user",
            kind: "text",
            body: item.text,
            client_id: item.client_id,
            task_id: null,
            turn_state: "pending",
            note: null,
          }))],
          tasks: [],
          cards: dismissed.includes("welcome-card") ? [] : [{
            id: "welcome-card",
            bubble_id: "welcome",
            type: "starter",
            status: "open",
            payload: { suggestions },
          }],
          memory: { about: "时区：Asia/Shanghai", rules: "", log: "" },
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/messages") {
        const chunks = [];
        req.on("data", (chunk) => chunks.push(chunk));
        req.on("end", () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString() || "{}");
          const messages = Array.isArray(parsed.messages) ? parsed.messages : [parsed];
          for (const item of messages) {
            if (!stored.some((saved) => saved.client_id === item.client_id)) stored.push(item);
          }
          res.writeHead(201, { "content-type": "application/json" });
          res.end("{}");
        });
        return;
      }
      if (req.method === "POST" && req.url === "/api/cards/welcome-card/dismiss") {
        dismissed.push("welcome-card");
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    let chrome;
    try {
      chrome = await openChrome(`http://127.0.0.1:${pageServer.address().port}/`);
      await chrome.evaluate(`new Promise((resolve, reject) => {
        const started = Date.now();
        const wait = () => {
          const button = [...document.querySelectorAll("button")].find((item) => item.dataset.act === "suggest");
          if (button) resolve(button.textContent);
          else if (Date.now() - started > 8000) reject(new Error(document.body.innerText));
          else setTimeout(wait, 20);
        };
        wait();
      })`);
      await chrome.evaluate(`(() => {
        [...document.querySelectorAll("button")].find((item) => item.dataset.act === "suggest").click();
        return "clicked";
      })()`);
      // Message storage and starter dismissal are separate HTTP requests.
      for (let i = 0; i < 50 && (!stored.length || !dismissed.length); i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(stored.map((item) => item.text), ["看看「财务群」最近在说什么"]);
      assert.deepEqual(dismissed, ["welcome-card"]);
    } finally {
      if (chrome) await chrome.close();
      await new Promise((resolve, reject) => pageServer.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe("question answers", () => {
  it("names what to fix before a card is submitted", () => {
    const choice = { id: "q", options: ["对"], multi: false, custom: false };
    assert.deepEqual(validateAnswers([choice], [{ id: "q", selected: [] }]), ["请选择一个"]);
    assert.deepEqual(
      validateAnswers([{ ...choice, multi: true, options: ["对", "不对"] }], [{ id: "q", selected: [] }]),
      ["请至少选一个"],
    );
    assert.deepEqual(validateAnswers([choice], [{ id: "q", selected: ["对", "不对"] }]), ["只能选一个"]);
    assert.deepEqual(
      validateAnswers([{ id: "q", options: [], custom: true }], [{ id: "q", selected: [], custom: "  " }]),
      ["请填写回答"],
    );
    assert.deepEqual(
      validateAnswers([{ id: "q", options: ["对"], custom: true }], [{ id: "q", selected: [], custom: "改成 300" }]),
      [],
    );
    assert.deepEqual(
      validateAnswers(
        [{ id: "q", options: [], custom: true }, { id: "", prompt: "不能提交" }],
        [{ id: "q", selected: [], custom: "好" }],
      ),
      ["有一道题没有可提交的身份，不能提交其余回答"],
    );
    assert.deepEqual(
      validateAnswers(
        [{ id: "q", options: ["好"], custom: false, read_only: true }, { id: "ok", options: ["好"], custom: false }],
        [{ id: "ok", selected: ["好"] }],
      ),
      ["有一道题没有可提交的身份，不能提交其余回答"],
    );
  });
});

describe("kernel http client", () => {
  it("reads late results through the http kernel after quiet polls", async () => {
    const { createServer } = require("node:http");
    const { mkdtemp } = require("node:fs/promises");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    const items = [];
    const calls = [];
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      calls.push(`${request.method} ${url.pathname}`);
      request.resume();
      if (url.pathname === "/v1/me/executors") {
        response.end(JSON.stringify([{
          executor_type: "inst-http",
          label: { literal: "Remote" },
          capabilities: { interactive: true, steer: false, cancel: true, prompts: false },
        }]));
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/me/runs") {
        response.end(JSON.stringify({
          run_id: "run-http",
          chain_id: "front-http",
          executor_id: "inst-http",
          status: "running",
          questions: [],
        }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-http") {
        response.end(JSON.stringify({
          run_id: "run-http",
          chain_id: "front-http",
          executor_id: "inst-http",
          status: "completed",
          questions: [],
          result: {},
        }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-http/items") {
        const after = Number(url.searchParams.get("after") ?? "0");
        const page = items.filter((item) => item.seq > after).slice(0, 100);
        const cursor = page.length > 0 ? page[page.length - 1].seq : after;
        response.end(JSON.stringify({ items: page, cursor }));
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "missing", message: "missing" } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-http-late-"));
    const kernel = createHttpKernel({
      origin: `http://127.0.0.1:${server.address().port}`,
      personalKey: "key",
    });
    let current = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-18T08:00:00.000Z"),
    });
    try {
      await current.start();
      await current.postMessage("check", "http-late");
      await current.poll();
      items.push({ seq: 1, kind: "result", body: { summary: "正式回答", evidence_event_ids: ["m1"] } });
      await current.poll();
      await current.poll();
      await current.poll();
      assert.deepEqual(agentAnswers(current), ["正式回答"]);
      for (let seq = 2; seq <= 101; seq += 1) items.push({ seq, kind: "transcript", body: {} });
      items.push({ seq: 102, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
      await current.poll();
      items.push({ seq: 103, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
      await current.poll();
      assert.deepEqual(agentAnswers(current), ["正式回答", "补充说明"]);
      assert.deepEqual(agentAnswers(current, true), ["b-src-m1", "b-src-m2"]);
      assert.equal(calls.filter((call) => call === "POST /v1/me/runs").length, 1);
      current.close();
      items.push({ seq: 104, kind: "result", body: { summary: "再补一句", evidence_event_ids: ["m3"] } });
      current = new PersonalAgent({
        dataDir,
        kernel,
        now: () => new Date("2026-12-18T08:05:00.000Z"),
      });
      await current.start();
      assert.deepEqual(agentAnswers(current), ["正式回答", "补充说明", "再补一句"]);
      assert.equal(calls.filter((call) => call === "POST /v1/me/runs").length, 1);
      assert.equal(calls.some((call) => call.startsWith("POST /v1/me/replies")), false);
    } finally {
      current.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("keeps a late answer when the event stream stays quiet and continues past a full item page", async () => {
    const { createServer } = require("node:http");
    const { mkdtemp } = require("node:fs/promises");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    const items = [];
    const calls = [];
    let events = 0;
    let stream = null;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      calls.push(`${request.method} ${url.pathname}`);
      request.resume();
      if (url.pathname === "/v1/me/executors") {
        response.end(JSON.stringify([{
          executor_type: "inst-http",
          label: { literal: "Remote" },
          capabilities: { interactive: true, steer: false, cancel: true, prompts: false },
        }]));
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/me/runs") {
        response.end(JSON.stringify({
          run_id: "run-sse",
          chain_id: "front-sse",
          executor_id: "inst-http",
          status: "running",
          questions: [],
        }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-sse") {
        response.end(JSON.stringify({
          run_id: "run-sse",
          chain_id: "front-sse",
          executor_id: "inst-http",
          status: "completed",
          questions: [],
          result: {},
        }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-sse/items") {
        const after = Number(url.searchParams.get("after") ?? "0");
        const page = items.filter((item) => item.seq > after).slice(0, 100);
        const cursor = page.length > 0 ? page[page.length - 1].seq : after;
        response.end(JSON.stringify({ items: page, cursor }));
        return;
      }
      if (url.pathname === "/v1/me/events") {
        events += 1;
        if (events === 1) {
          response.writeHead(503, { "content-type": "text/plain" });
          response.end("unavailable");
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        response.write(": open\n\n");
        stream = response;
        return;
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "missing", message: "missing" } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-http-sse-"));
    const kernel = createHttpKernel({
      origin: `http://127.0.0.1:${server.address().port}`,
      personalKey: "key",
    });
    let current = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-18T08:10:00.000Z"),
    });
    try {
      await current.start();
      await current.postMessage("check", "http-sse");
      await current.poll();
      items.push({ seq: 1, kind: "result", body: { summary: "正式回答", evidence_event_ids: ["m1"] } });
      await current.poll();
      await current.poll();
      assert.deepEqual(agentAnswers(current), ["正式回答"]);
      assert.equal(events >= 2, true);
      assert.equal(calls.filter((call) => call === "GET /v1/me/events").length, events);
      for (let seq = 2; seq <= 2001; seq += 1) items.push({ seq, kind: "transcript", body: {} });
      items.push({ seq: 2002, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
      await current.poll();
      assert.deepEqual(agentAnswers(current), ["正式回答"]);
      await current.poll();
      items.push({ seq: 2003, kind: "result", body: { summary: "补充说明", evidence_event_ids: ["m2"] } });
      await current.poll();
      assert.deepEqual(agentAnswers(current), ["正式回答", "补充说明"]);
      assert.deepEqual(agentAnswers(current, true), ["b-src-m1", "b-src-m2"]);
      stream?.destroy();
      await current.poll();
      assert.deepEqual(agentAnswers(current), ["正式回答", "补充说明"]);
      assert.equal(calls.filter((call) => call === "POST /v1/me/runs").length, 1);
      assert.equal(calls.some((call) => call.startsWith("POST /v1/me/replies")), false);
      current.close();
      current = new PersonalAgent({
        dataDir,
        kernel,
        now: () => new Date("2026-12-18T08:15:00.000Z"),
      });
      await current.start();
      assert.deepEqual(agentAnswers(current), ["正式回答", "补充说明"]);
      assert.equal(calls.filter((call) => call === "POST /v1/me/runs").length, 1);
    } finally {
      current.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("reads each sealed cursor once and still catches a late notice", async () => {
    const { agent, kernel } = await openAgent();
    try {
      const ids = [];
      for (let index = 0; index < 7; index += 1) {
        await agent.postMessage(`问${index}`, `empty-scan-${index}`);
        const runId = kernel.starts[index].returned.run_id;
        ids.push(runId);
        kernel.complete(runId, "");
        await agent.poll();
      }
      kernel.holdMoves = true;
      const beforeItems = kernel.itemReads.length;
      const beforeRuns = kernel.runReads.length;
      await agent.poll();
      const firstItems = kernel.itemReads.slice(beforeItems);
      const firstRuns = kernel.runReads.slice(beforeRuns);
      const firstKeys = firstItems.map((read) => `${read.runId}@${read.after}`);
      assert.equal(new Set(firstKeys).size, firstKeys.length);
      assert.equal(firstItems.length <= 4 && firstItems.length < 7, true);
      assert.equal(firstRuns.length <= 4 && firstRuns.length < 7, true);
      const target = ids[ids.length - 1];
      kernel.pushItem(target, {
        seq: 1,
        kind: "result",
        body: { summary: "补上了", evidence_event_ids: ["late-notice"] },
      });
      let seen = false;
      for (let turn = 0; turn < 4 && !seen; turn += 1) {
        const itemMark = kernel.itemReads.length;
        const runMark = kernel.runReads.length;
        await agent.poll();
        const reads = kernel.itemReads.slice(itemMark);
        const keys = reads.map((read) => `${read.runId}@${read.after}`);
        assert.equal(new Set(keys).size, keys.length);
        assert.equal(reads.length <= 4, true);
        assert.equal(kernel.runReads.slice(runMark).length <= 4, true);
        seen = agent.snapshot().bubbles.some((bubble) => bubble.body === "补上了");
      }
      assert.equal(seen, true);
      assert.equal(kernel.starts.length, 7);
    } finally {
      agent.close();
    }
  });

  it("bounds sealed item reads on a quiet poll", async () => {
    const { agent, kernel } = await openAgent();
    try {
      for (let index = 0; index < 6; index += 1) {
        await agent.postMessage(`问${index}`, `quiet-${index}`);
        kernel.complete(kernel.starts[index].returned.run_id, `答${index}`);
        await agent.poll();
      }
      const before = kernel.itemReads.length;
      await agent.poll();
      const seen = new Set(kernel.itemReads.slice(before).map((read) => read.runId));
      assert.equal(seen.size >= 1 && seen.size <= 4 && seen.size < 6, true);
    } finally {
      agent.close();
    }
  });

  it("maps catalog capabilities and run questions without sharing kernel types", async () => {
    const { createServer } = require("node:http");
    const server = createServer((request, response) => {
      if (request.url === "/v1/me/executors") {
        response.end(JSON.stringify([{
          executor_type: "inst-http",
          label: { literal: "Remote" },
          capabilities: { interactive: true, steer: false, cancel: true, prompts: true },
        }]));
        return;
      }
      if (request.url === "/v1/me/workspace" && request.method === "GET") {
        response.end(JSON.stringify({ root: null, ready: false }));
        return;
      }
      if (request.url === "/v1/me/workspace" && request.method === "PUT") {
        let raw = "";
        request.on("data", (chunk) => { raw += chunk; });
        request.on("end", () => {
          const body = JSON.parse(raw);
          response.end(JSON.stringify({ root: body.root, ready: true }));
        });
        return;
      }
      response.end(JSON.stringify({
        run_id: "run-1",
        chain_id: "front-1",
        executor_id: "inst-http",
        status: "waiting_human",
        source: { thread_id: "sess-http" },
        workspace: { path: "/tmp/wt", branch: "regenic/g-step1", base: "aaa", head: "bbb", target: "main" },
        questions: [{
          question_id: "q_bbbbbbbbbbbbbbbbbbbbbbbb",
          prompt: {
            prompt_id: "p1",
            questions: [
              { id: "q", prompt: "继续吗？", multi_select: true, allow_custom: true, options: [{ label: "继续" }] },
              { id: "note", prompt: "补充" },
              { prompt: "不能提交的题", options: [{ label: "甲" }] },
              { id: "shown", prompt: "只读", read_only: true, options: [{ label: "乙" }] },
            ],
          },
        }],
      }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const kernel = createHttpKernel({
        origin: `http://127.0.0.1:${server.address().port}`,
        personalKey: "key",
      });
      const executors = await kernel.listExecutors();
      assert.equal(executors[0].id, "inst-http");
      assert.equal(executors[0].interactive, true);
      assert.equal(executors[0].steer, false);
      assert.equal(executors[0].continue, false);
      assert.equal(executors[0].worktree, false);
      const run = await kernel.getRun("run-1");
      assert.equal(run.questions[0].items[0].options[0], "继续");
      assert.equal(run.questions[0].items[0].multi, true);
      assert.equal(run.questions[0].items[0].custom, true);
      assert.equal(run.questions[0].items[1].options.length, 0);
      assert.equal(run.questions[0].items[1].custom, true);
      assert.equal(run.questions[0].items[1].multi, false);
      assert.equal(run.questions[0].items[2].id, "");
      assert.equal(run.questions[0].items[2].prompt, "不能提交的题");
      assert.equal(run.questions[0].items[2].read_only, true);
      assert.equal(run.questions[0].items[3].id, "shown");
      assert.equal(run.questions[0].items[3].read_only, true);
      assert.equal(run.source_thread_id, "sess-http");
      assert.equal(run.workspace.branch, "regenic/g-step1");
      assert.equal(run.workspace.target, "main");
      assert.deepEqual(await kernel.getWorkspace(), { root: null, ready: false });
      assert.deepEqual(await kernel.putWorkspace({ root: "/tmp/repo" }), { root: "/tmp/repo", ready: true });
    } finally {
      server.close();
    }
  });

  it("renders an open action for a continue card and choices for an unresolved one", () => {
    const html = agentPageHtml();
    assert.match(html, /card\.type === "continue"/);
    assert.match(html, /card\.type === "unresolved"/);
    assert.match(html, /打开原会话/);
    assert.match(html, /button\.dataset\.thread/);
    assert.match(html, /source-open/);
    assert.match(html, /data-act="release"[^>]*>先继续/);
    assert.match(html, /data-act="leave"[^>]*>结束这一轮/);
    assert.match(html, /都不会重新执行/);
    assert.match(html, /card\.payload\.requested/);
    assert.match(html, /处理中/);
    assert.doesNotMatch(html, /似乎卡住了/);
    assert.match(html, /schedule-try/);
    assert.match(html, /结果待确认/);
    assert.match(html, /"已结束"/);
    assert.match(html, /未完成/);
    assert.match(html, /最近更新 /);
    assert.match(html, /updateTimers/);
    assert.match(html, /activity\.updated_at/);
    assert.match(html, /control\.disabled = true/);
    assert.match(html, /bubble\.kind === "activity"/);
    assert.match(html, /class="activity-fact"/);
    assert.match(html, /<details data-progress="[^"]+"><summary>/);
    assert.match(html, /activity-progress/);
    assert.match(html, /已处理/);
    assert.match(html, /正在处理/);
    assert.match(html, /quietStep/);
    assert.match(html, /const stepKind = function stepKind/);
    assert.match(html, /data-act="stop-turn"/);
    assert.match(html, /另有 /);
    assert.match(html, /接不上助手的工具/);
    assert.match(html, /isShownAnswer/);
    assert.match(html, /entry_kind === "message"/);
    assert.match(html, /delivery === "shown"/);
    assert.match(html, /agent answer/);
    assert.match(html, /<details class="card-hint">/);
    assert.match(html, /item\.kind === "source"/);
    assert.match(html, /projection\.association === "unbound"/);
    assert.match(html, /projection\.source_thread_id/);
    assert.match(html, /source-section/);
    assert.match(html, /data-association/);
    assert.match(html, /class="source-trail/);
    assert.match(html, /未归属到某一轮/);
    assert.match(html, /来源会话 · /);
    assert.match(html, /is-plain/);
  });

  it("posts recent conversation on the context field, not inside the task", async () => {
    const { createServer } = require("node:http");
    let posted = null;
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        posted = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        response.end(JSON.stringify({
          run_id: "run-ctx",
          chain_id: posted.chain_id,
          executor_id: posted.executor_id,
          status: "running",
          questions: [],
        }));
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const kernel = createHttpKernel({
        origin: `http://127.0.0.1:${server.address().port}`,
        personalKey: "key",
      });
      const context = {
        type: "recent_conversation",
        messages: [{ role: "user", text: "上一句" }, { role: "assistant", text: "先前回答" }],
      };
      await kernel.startRun({
        chainId: "front-1",
        executorId: "inst-http",
        task: "当前问题",
        clientRequestId: "turn-1",
        context,
      });
      assert.equal(posted.task, "当前问题");
      assert.deepEqual(posted.context, context);
      assert.equal(posted.task.includes("上一句"), false);
    } finally {
      server.close();
    }
  });

  it("reads activity facts from a source session and ignores other records", async () => {
    const { createServer } = require("node:http");
    let url = "";
    const server = createServer((request, response) => {
      url = request.url;
      response.end(JSON.stringify([
        {
          record_class: "utterance",
          title: "会话标题",
          body_text: "这是回答",
          native_type: "assistant/message",
          event: { id: "evt-msg", ingested_at: "2026-12-18T02:00:00.000Z", occurred_at: "2026-12-18T02:00:00.000Z" },
        },
        {
          record_class: "utterance",
          kind: "assistant",
          body_text: "旧内核回答",
          event: { id: "evt-legacy", ingested_at: "2026-12-18T01:58:00.000Z", occurred_at: "2026-12-18T01:58:00.000Z" },
        },
        {
          record_class: "utterance",
          kind: "user",
          body_text: "用户自己的话",
          event: { id: "evt-user", ingested_at: "2026-12-18T01:58:30.000Z" },
        },
        {
          record_class: "utterance",
          purpose: "message",
          kind: "user",
          direction: "outbound",
          body_text: "用户请求原文",
          surface: { request_id: "turn-b1" },
          event: { id: "evt-echo", ingested_at: "2026-12-18T01:58:40.000Z" },
        },
        {
          record_class: "utterance",
          purpose: "message",
          title: "会话标题",
          body_text: "可见回答",
          surface: { request_id: "rpc-other" },
          event: { id: "evt-visible", ingested_at: "2026-12-18T01:59:00.000Z", occurred_at: "2026-12-18T01:59:00.000Z" },
        },
        {
          record_class: "utterance",
          purpose: "question",
          body_text: "选一个",
          event: { id: "evt-q", ingested_at: "2026-12-18T01:59:30.000Z" },
        },
        {
          record_class: "activity",
          title: "不该当标题",
          native_type: "tool/call",
          body_text: "Read",
          surface: { request_id: "turn-b1" },
          event: {
            id: "evt-tool",
            ingested_at: "2026-12-18T02:01:00.000Z",
            occurred_at: "2026-12-18T02:01:00.000Z",
            attrs: { payload: { path: "a.ts" } },
          },
        },
        {
          record_class: "activity",
          native_type: "message/delta",
          body_text: "增量",
          event: {
            id: "evt-delta",
            ingested_at: "2026-12-18T02:02:00.000Z",
            occurred_at: "not a time",
            attrs: { payload: { text: "x".repeat(500) } },
          },
        },
        {
          record_class: "status",
          body_text: "回合结束",
          native_type: "turn/end",
          turn: { state: "ended", ok: true },
          event: { id: "evt-status", ingested_at: "2026-12-18T02:03:00.000Z", occurred_at: "2026-12-18T02:03:00.000Z" },
        },
      ]));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const kernel = createHttpKernel({
        origin: `http://127.0.0.1:${server.address().port}`,
        personalKey: "key",
      });
      const page = await kernel.listThreadActivities("sess act", { at: "2026-12-18T01:00:00.000Z", id: "evt-0" });
      assert.match(url, /\/v1\/me\/inbox\?/);
      assert.match(url, /thread_id=sess(\+|%20)act/);
      assert.match(url, /since=/);
      assert.match(url, /since_id=evt-0/);
      assert.deepEqual(page.facts.map((fact) => fact.id), ["evt-tool", "evt-delta"]);
      assert.equal(page.facts[0].native_type, "tool/call");
      assert.equal(page.facts[0].text, "Read");
      assert.equal(page.facts[0].request_id, "turn-b1");
      assert.equal(page.facts[0].payload, JSON.stringify({ path: "a.ts" }));
      assert.deepEqual(page.messages, [
        {
          id: "evt-legacy",
          text: "旧内核回答",
          occurred_at: "2026-12-18T01:58:00.000Z",
          speaker: "assistant",
        },
        {
          id: "evt-visible",
          text: "可见回答",
          request_id: "rpc-other",
          occurred_at: "2026-12-18T01:59:00.000Z",
        },
      ]);
      assert.equal(JSON.stringify(page).includes("用户自己的话"), false);
      assert.equal(JSON.stringify(page).includes("用户请求原文"), false);
      assert.equal(page.facts[0].occurred_at, "2026-12-18T02:01:00.000Z");
      assert.equal(JSON.stringify(page).includes("会话标题"), false);
      assert.equal(JSON.stringify(page).includes("这是回答"), false);
      assert.equal(JSON.stringify(page).includes("不该当标题"), false);
      assert.equal(JSON.stringify(page.messages).includes("回合结束"), false);
      assert.deepEqual(page.statuses, [{
        id: "evt-status",
        occurred_at: "2026-12-18T02:03:00.000Z",
        native_type: "turn/end",
        turn_state: "ended",
        turn_ok: true,
      }]);
      assert.equal(page.facts[1].payload.length, 401);
      assert.equal(page.facts[1].payload.endsWith("…"), true);
      assert.equal(page.facts[1].occurred_at, undefined);
      assert.deepEqual(page.cursor, { at: "2026-12-18T02:03:00.000Z", id: "evt-status" });
    } finally {
      server.close();
    }
  });

  it("does not show a delivery when the next schedule page is unavailable", async () => {
    const { createServer } = require("node:http");
    const { mkdtemp } = require("node:fs/promises");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    let destination = "";
    let phase = "idle";
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      request.resume();
      if (url.pathname === "/v1/me/executors") {
        response.end(JSON.stringify([{
          executor_type: "inst-http",
          label: { literal: "Remote" },
          capabilities: { interactive: true, steer: false, cancel: true, prompts: false },
        }]));
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/me/runs") {
        response.end(JSON.stringify({
          run_id: "run-feed",
          chain_id: "front-feed",
          executor_id: "inst-http",
          status: "running",
          questions: [],
        }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-feed") {
        response.end(JSON.stringify({
          run_id: "run-feed",
          chain_id: "front-feed",
          executor_id: "inst-http",
          status: "completed",
          questions: [],
          result: {},
        }));
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-feed/items") {
        response.end(JSON.stringify({ items: [], cursor: 0 }));
        return;
      }
      if (url.pathname === "/v1/me/schedule-deliveries") {
        const after = url.searchParams.get("after");
        const send = (deliveries, cursor) => {
          response.end(JSON.stringify({ deliveries, cursor }));
        };
        const notify = (key, body) => ({
          key,
          schedule_id: "daily",
          run_id: `run-${key}`,
          destination_id: destination,
          body,
          disposition: "notify",
        });
        if (phase === "idle" || !destination) {
          send([], after);
          return;
        }
        if (phase === "miss-page") {
          if (!after) {
            send([notify("daily/miss", "不该出现")], "1");
            return;
          }
          phase = "miss-cancel";
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "missing", message: "missing" } }));
          return;
        }
        if (phase === "miss-cancel") {
          if (after === "1") {
            send([{ ...notify("daily/miss", "不该出现"), disposition: "cancelled" }], "2");
            return;
          }
          phase = "ok-page";
          send([], "2");
          return;
        }
        if (phase === "ok-page") {
          if (after === "2") {
            send([notify("daily/ok", "可以出现")], "3");
            return;
          }
          phase = "ok-recover";
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { code: "missing", message: "missing" } }));
          return;
        }
        if (phase === "ok-recover") {
          send([], after ?? "3");
          return;
        }
      }
      response.writeHead(404, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "missing", message: "missing" } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-http-feed-"));
    const kernel = createHttpKernel({
      origin: `http://127.0.0.1:${server.address().port}`,
      personalKey: "key",
    });
    const current = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-18T09:00:00.000Z"),
    });
    try {
      await current.start();
      await current.postMessage("每天调研", "http-feed");
      await current.poll();
      destination = current.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
      phase = "miss-page";
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("不该出现")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/miss").shown, 0);
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("不该出现")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/miss").disposition, "cancelled");
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("可以出现")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/ok").shown, 0);
      await current.poll();
      const shown = current.snapshot().bubbles.filter((bubble) => bubble.body.includes("可以出现"));
      assert.equal(shown.length, 1);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/ok").shown, 1);
      await current.poll();
      assert.equal(current.snapshot().bubbles.filter((bubble) => bubble.body.includes("可以出现")).length, 1);
    } finally {
      current.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("keeps a pending delivery hidden when the restarted feed fails", async () => {
    const { createServer } = require("node:http");
    const { mkdtemp } = require("node:fs/promises");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    let destination = "";
    let mode = "idle";
    let failCode = 404;
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      request.resume();
      const send = (body, status = 200) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (url.pathname === "/v1/me/executors") {
        send([{
          executor_type: "inst-http",
          label: { literal: "Remote" },
          capabilities: { interactive: true, steer: false, cancel: true, prompts: false },
        }]);
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/me/runs") {
        send({
          run_id: "run-feed",
          chain_id: "front-feed",
          executor_id: "inst-http",
          status: "running",
          questions: [],
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-feed") {
        send({
          run_id: "run-feed",
          chain_id: "front-feed",
          executor_id: "inst-http",
          status: "completed",
          questions: [],
          result: {},
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-feed/items") {
        send({ items: [], cursor: 0 });
        return;
      }
      if (url.pathname === "/v1/me/schedule-deliveries") {
        const after = url.searchParams.get("after");
        const row = (disposition) => ({
          key: "daily/hold",
          schedule_id: "daily",
          run_id: "run-hold",
          destination_id: destination,
          body: "待核对",
          disposition,
        });
        if (mode === "idle" || !destination) {
          send({ deliveries: [], cursor: after });
          return;
        }
        if (mode === "split") {
          if (!after) {
            send({ deliveries: [row("notify")], cursor: "1" });
            return;
          }
          send({ error: { code: "unavailable", message: "unavailable" } }, 503);
          return;
        }
        if (mode === "fail") {
          send({ error: { code: "missing", message: "missing" } }, failCode);
          return;
        }
        if (mode === "recover-cancel") {
          if (after === "1") {
            send({ deliveries: [row("cancelled")], cursor: "2" });
            return;
          }
          send({ deliveries: [], cursor: after ?? "2" });
          return;
        }
        if (mode === "recover-empty") {
          send({ deliveries: [], cursor: after ?? "1" });
          return;
        }
      }
      send({ error: { code: "missing", message: "missing" } }, 404);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const open = async () => {
        const dataDir = await mkdtemp(join(tmpdir(), "regenic-http-restart-"));
        const first = createHttpKernel({ origin, personalKey: "key" });
        let current = new PersonalAgent({
          dataDir,
          kernel: first,
          now: () => new Date("2026-12-18T09:30:00.000Z"),
        });
        await current.start();
        await current.postMessage("每天调研", "http-restart");
        await current.poll();
        destination = current.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
        mode = "split";
        await current.poll();
        assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("待核对")), false);
        assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/hold").shown, 0);
        current.close();
        return { dataDir };
      };
      for (const code of [404, 405, 501]) {
        destination = "";
        mode = "idle";
        const { dataDir } = await open();
        failCode = code;
        mode = "fail";
        const restarted = new PersonalAgent({
          dataDir,
          kernel: createHttpKernel({ origin, personalKey: "key" }),
          now: () => new Date("2026-12-18T09:40:00.000Z"),
        });
        await restarted.start();
        assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("待核对")), false);
        assert.equal(restarted.snapshot().deliveries.find((row) => row.key === "daily/hold").shown, 0);
        mode = "recover-cancel";
        await restarted.poll();
        assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.body.includes("待核对")), false);
        assert.equal(restarted.snapshot().deliveries.find((row) => row.key === "daily/hold").disposition, "cancelled");
        assert.equal(restarted.snapshot().deliveries.find((row) => row.key === "daily/hold").shown, 0);
        restarted.close();
      }
      destination = "";
      mode = "idle";
      const shown = await open();
      mode = "fail";
      failCode = 404;
      const recovered = new PersonalAgent({
        dataDir: shown.dataDir,
        kernel: createHttpKernel({ origin, personalKey: "key" }),
        now: () => new Date("2026-12-18T09:50:00.000Z"),
      });
      await recovered.start();
      mode = "recover-empty";
      await recovered.poll();
      assert.equal(recovered.snapshot().bubbles.filter((bubble) => bubble.body.includes("待核对")).length, 1);
      await recovered.poll();
      assert.equal(recovered.snapshot().bubbles.filter((bubble) => bubble.body.includes("待核对")).length, 1);
      recovered.close();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("does not show a delivery from a malformed schedule page", async () => {
    const { createServer } = require("node:http");
    const { mkdtemp } = require("node:fs/promises");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    let destination = "";
    let mode = "idle";
    const server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      request.resume();
      const send = (body, status = 200) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      };
      if (url.pathname === "/v1/me/executors") {
        send([{
          executor_type: "inst-http",
          label: { literal: "Remote" },
          capabilities: { interactive: true, steer: false, cancel: true, prompts: false },
        }]);
        return;
      }
      if (request.method === "POST" && url.pathname === "/v1/me/runs") {
        send({
          run_id: "run-bad",
          chain_id: "front-bad",
          executor_id: "inst-http",
          status: "running",
          questions: [],
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-bad") {
        send({
          run_id: "run-bad",
          chain_id: "front-bad",
          executor_id: "inst-http",
          status: "completed",
          questions: [],
          result: {},
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/v1/me/runs/run-bad/items") {
        send({ items: [], cursor: 0 });
        return;
      }
      if (url.pathname === "/v1/me/schedule-deliveries") {
        const after = url.searchParams.get("after");
        const notify = {
          key: "daily/hold",
          schedule_id: "daily",
          run_id: "run-hold",
          destination_id: destination,
          body: "待核对",
          disposition: "notify",
        };
        if (mode === "idle" || !destination) {
          send({ deliveries: [], cursor: after });
          return;
        }
        if (!after) {
          send({ deliveries: [notify], cursor: "1" });
          return;
        }
        if (mode === "empty-object") {
          send({});
          return;
        }
        if (mode === "partial") {
          send({ deliveries: [{ key: "daily/hold", disposition: "cancelled" }], cursor: "2" });
          return;
        }
        if (mode === "mixed") {
          send({
            deliveries: [
              { ...notify, key: "daily/other", body: "另一条" },
              { key: "daily/bad", disposition: "cancelled" },
            ],
            cursor: "2",
          });
          return;
        }
        if (mode === "cancel") {
          send({
            deliveries: [{ ...notify, disposition: "cancelled" }],
            cursor: "2",
          });
          return;
        }
        send({ deliveries: [], cursor: after });
        return;
      }
      send({ error: { code: "missing", message: "missing" } }, 404);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-http-malformed-"));
    const kernel = createHttpKernel({ origin, personalKey: "key" });
    const current = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-18T10:00:00.000Z"),
    });
    try {
      await current.start();
      await current.postMessage("每天调研", "http-malformed");
      await current.poll();
      destination = current.snapshot().bubbles.find((bubble) => bubble.body === "每天调研").id;
      mode = "empty-object";
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("待核对")), false);
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/hold").shown, 0);
      mode = "partial";
      await current.poll();
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/hold").disposition, "notify");
      await new Promise((resolve) => setTimeout(resolve, 300));
      mode = "mixed";
      await current.poll();
      assert.equal(current.snapshot().deliveries.some((row) => row.key === "daily/other"), false);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("待核对")), false);
      await new Promise((resolve) => setTimeout(resolve, 600));
      mode = "cancel";
      await current.poll();
      assert.equal(current.snapshot().deliveries.find((row) => row.key === "daily/hold").disposition, "cancelled");
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("待核对")), false);
      mode = "empty";
      await current.poll();
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("待核对")), false);
      assert.equal(current.snapshot().bubbles.some((bubble) => bubble.body.includes("另一条")), false);
    } finally {
      current.close();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("does not treat an unreadable client-call list as empty", async () => {
    const { createServer } = require("node:http");
    const server = createServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/v1/me/client-calls") {
        response.end(JSON.stringify({}));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: { code: "missing", message: "missing" } }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const kernel = createHttpKernel({
        origin: `http://127.0.0.1:${server.address().port}`,
        personalKey: "key",
      });
      await assert.rejects(() => kernel.listClientCalls(), /client calls are unreadable/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

async function waitForComposer(chrome) {
  await chrome.evaluate(`new Promise((resolve, reject) => {
    const started = Date.now();
    const wait = () => {
      if (document.querySelector("#send-wait")?.hidden) {
        const draft = document.querySelector("#draft");
        const send = document.querySelector("#send");
        if (!send.disabled) return reject(new Error("empty draft enabled send"));
        draft.value = "test";
        draft.dispatchEvent(new Event("input", { bubbles: true }));
        if (send.disabled) return reject(new Error("typing did not enable send"));
        draft.value = "";
        draft.dispatchEvent(new Event("input", { bubbles: true }));
        if (!send.disabled) return reject(new Error("clearing draft did not disable send"));
        resolve("ready");
      } else if (Date.now() - started > 8000) reject(new Error("composer not ready"));
      else setTimeout(wait, 20);
    };
    wait();
  })`);
}

async function openChrome(url) {
  if (!testChrome || chromeStartupFailed) throw new Error("Browser tests are disabled");
  const { createServer } = require("node:http");
  let child;
  try {
    const port = await new Promise((resolve, reject) => {
      const probe = createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const value = probe.address().port;
        probe.close(() => resolve(value));
      });
    });
    const profile = await mkdtemp(join(tmpdir(), "regenic-page-"));
    child = spawn(testChrome, [
      "--headless=new",
      "--disable-gpu",
      "--disable-breakpad",
      "--disable-crash-reporter",
      "--noerrdialogs",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-allow-origins=*",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "about:blank",
    ], { stdio: "ignore" });
    let startupError;
    child.once("error", (error) => { startupError = error; });
    child.once("exit", (code, signal) => {
      startupError = new Error(`Chrome exited before connecting: ${signal ?? code}`);
    });
    let page = null;
    for (let i = 0; i < 150 && !page; i += 1) {
      if (startupError) throw startupError;
      try {
        const list = await fetch(`http://127.0.0.1:${port}/json/list`, {
          signal: AbortSignal.timeout(1000),
        }).then((response) => response.json());
        page = list.find((item) => item.type === "page" && item.webSocketDebuggerUrl);
      } catch {
        page = null;
      }
      if (!page) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!page) throw new Error("Chrome 调试端口没有起来");
    return await attachChrome(url, child, page);
  } catch (error) {
    chromeStartupFailed = true;
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill();
    throw error;
  }
}

async function attachChrome(url, child, page) {
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", reject, { once: true });
  });
  let next = 0;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    waiter(message);
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = next + 1;
    next = id;
    pending.set(id, resolve);
    socket.send(JSON.stringify({ id, method, params }));
  });
  await send("Page.enable");
  await send("Page.navigate", { url });
  return {
    async evaluate(expression) {
      const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (result.result && result.result.exceptionDetails) {
        throw new Error(JSON.stringify(result.result.exceptionDetails));
      }
      return result.result && result.result.result ? result.result.result.value : undefined;
    },
    async navigate(target) {
      await send("Page.navigate", { url: target });
      await new Promise((resolve) => setTimeout(resolve, 300));
    },
    async close() {
      socket.close();
      child.kill("SIGKILL");
    },
  };
}

function holdKernel(kernel, name) {
  let release = () => {};
  const promise = new Promise((resolve) => { release = resolve; });
  kernel.holds[name] = promise;
  return {
    ready: async () => {
      for (let i = 0; i < 50 && kernel.gated !== name; i += 1) {
        await new Promise((done) => setTimeout(done, 10));
      }
      assert.equal(kernel.gated, name);
    },
    release: () => {
      kernel.holds[name] = null;
      release();
    },
  };
}

async function openSend(agent, kernel) {
  await agent.postMessage("发给财务", "send");
  kernel.pending(kernel.starts[0].returned.run_id, "send_message", {"thread_id": "demo:room", "text": "本周合计 200"});
  await agent.poll();
  return agent.snapshot().cards.find((card) => card.type === "send");
}

function agentAnswers(agent, ids) {
  return agent.snapshot().bubbles
    .filter((bubble) => bubble.role === "agent" && bubble.kind === "text" && bubble.id !== "welcome")
    .map((bubble) => ids ? bubble.id : bubble.body);
}

function assistantLine(id, text, requestId, at) {
  return {
    record_class: "utterance",
    purpose: "message",
    kind: "assistant",
    direction: "inbound",
    request_id: requestId,
    body_text: text,
    event: { id, ingested_at: at, occurred_at: at },
  };
}

async function openAgent(now = () => new Date("2026-12-16T07:00:00.000Z")) {
  const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-"));
  const kernel = new FakeKernel();
  const agent = new PersonalAgent({
    dataDir,
    kernel,
    now,
    timeZone: "Asia/Shanghai",
  });
  await agent.start();
  return { agent, kernel, dataDir };
}

class FakeKernel {
  constructor() {
    this.starts = [];
    this.answers = [];
    this.inputs = [];
    this.flows = [];
    this.flowRuns = [];
    this.tries = [];
    this.itemLog = new Map();
    this.itemReads = [];
    this.runReads = [];
    this.deliveryLog = [];
    this.replies = [];
    this.stops = [];
    this.steerStatus = "delivered";
    this.runs = new Map();
    this.externalCalls = [];
    this.sequence = 0;
    this.holds = {};
    this.threads = [];
    this.activityLog = [];
    this.activityReads = [];
    this.activityError = null;
    this.sourceFiles = new Map();
    this.statusMoves = new Set();
  }

  async listRecentThreads() {
    return this.threads;
  }

  pushThreadEvent(threadId, row) {
    this.activityLog.push({ thread_id: threadId, ...row });
  }

  async inboxHistory() {
    return this.history !== false;
  }

  async listThreadActivities(threadId, after, history) {
    this.activityReads.push({ threadId, after: after ?? null, history: history === true });
    if (this.activityError) {
      const error = this.activityError;
      this.activityError = null;
      throw error;
    }
    const { readThreadActivityPage, fillSourceFiles } = require("../dist/kernel");
    const rows = this.activityLog.filter((row) => row.thread_id === threadId).filter((row) => {
      if (!after) return true;
      const at = row.event && row.event.ingested_at;
      const id = row.event && row.event.id;
      return at > after.at || (at === after.at && id > after.id);
    });
    const page = readThreadActivityPage(rows);
    await fillSourceFiles(page, async (eventId, part) => this.sourceFiles.get(`${eventId}:${part}`));
    return page;
  }

  async gate(name) {
    const hold = this.holds[name];
    if (!hold) return;
    this.gated = name;
    try {
      await hold;
    } finally {
      if (this.gated === name) this.gated = null;
    }
  }

  async clientTools() {
    return true;
  }

  async listExecutors() {
    await this.gate("list");
    const worktree = this.worktree === true;
    return [
      { id: "inst-a", label: "DSH", interactive: true, steer: false, continue: false, cancel: false, prompts: true, client_tools: true, worktree },
      { id: "inst-b", label: "Cursor", interactive: true, steer: true, continue: true, cancel: true, prompts: true, client_tools: true, worktree },
    ];
  }

  async listFlows() {
    return this.flows;
  }

  async updateFlow(id, config) {
    const flow = this.flows.find((item) => item.id === id);
    if (flow) flow.config = config;
    return { enabled: config.enabled === true };
  }

  async tryFlow(id) {
    this.tries.push(id);
    return {};
  }

  async flowActivity() {
    return this.flowRuns;
  }

  async startRun(input) {
    if (this.holdStart) {
      this.holdStarted = true;
      await this.holdStart;
      this.holdStart = null;
    }
    if (this.failNextStart) {
      this.failNextStart = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
    if (this.rejectNextStart) {
      const rejected = this.rejectNextStart;
      this.rejectNextStart = null;
      throw rejected;
    }
    if (input.workspace && this.worktreeError) {
      throw new KernelRequestError(409, this.worktreeError, "This repository already has 8 open worktrees.");
    }
    const prior = this.starts.find((item) => item.clientRequestId === input.clientRequestId);
    if (prior) {
      if (prior.task !== input.task || prior.chainId !== input.chainId || prior.executorId !== input.executorId
        || JSON.stringify(prior.context ?? null) !== JSON.stringify(input.context ?? null)) {
        throw new KernelRequestError(409, "request_conflict", "conflict");
      }
      return prior.returned;
    }
    const run = {
      run_id: `run-${++this.sequence}`,
      chain_id: input.chainId,
      executor_id: input.executorId,
      status: "running",
      questions: [],
      pending_calls: [],
    };
    if (input.workspace) {
      run.workspace = {
        path: "/tmp/regenic-wt/" + input.workspace.name,
        branch: "regenic/" + input.workspace.name,
        base: "basecommit",
        head: "headcommit",
        target: "main",
      };
      this.worktrees = this.worktrees ?? new Map();
      this.worktrees.set(input.workspace.name, {
        ...run.workspace,
        diff: "diff --git a/shared.txt b/shared.txt\n+from-" + input.workspace.name + "\n",
      });
    }
    this.runs.set(run.run_id, run);
    this.starts.push({ ...input, returned: run });
    if (this.loseNextStart) {
      this.loseNextStart = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
    if (this.uncertainNextStart) {
      this.uncertainNextStart = false;
      throw new KernelRequestError(409, "execution_start_uncertain", "启动结果还不能确认");
    }
    return run;
  }

  async listItems(runId, after) {
    this.itemReads.push({ runId, after });
    const items = (this.itemLog.get(runId) ?? []).filter((item) => item.seq > after).slice(0, 100);
    const cursor = items.length > 0 ? items[items.length - 1].seq : after;
    return { items, cursor };
  }

  async listScheduleDeliveries(after) {
    const seq = Number(after ?? "0");
    const page = this.deliveryLog.filter((item) => item.seq > seq).slice(0, this.deliveryPage ?? this.deliveryLog.length);
    const cursor = page.length > 0 ? String(page[page.length - 1].seq) : (after ?? "0");
    return {
      cursor,
      deliveries: page.map((delivery) => delivery),
    };
  }

  pushDelivery(delivery) {
    this.deliveryLog.push({ seq: this.deliveryLog.length + 1, ...delivery });
  }

  async itemMoves(cursors) {
    if (this.holdMoves) return [];
    return cursors.flatMap((cursor) => {
      const items = this.itemLog.get(cursor.runId) ?? [];
      return items.some((item) => item.seq > cursor.after) ? [cursor.runId] : [];
    });
  }

  async runMoves() {
    const ids = [...this.statusMoves];
    this.statusMoves.clear();
    return ids;
  }

  pushItem(runId, item) {
    const items = this.itemLog.get(runId) ?? [];
    items.push(item);
    this.itemLog.set(runId, items);
  }

  async worktreeDiff(name, cursor) {
    const tree = this.worktrees?.get(name);
    if (!tree) {
      const error = new Error("missing worktree");
      error.httpStatus = 404;
      error.code = "not_found";
      throw error;
    }
    if (cursor) {
      return {
        name,
        base: tree.base,
        head: tree.head,
        files: [],
        diff: "+page-two\n",
        cursor,
        next_cursor: null,
      };
    }
    return {
      name,
      base: tree.base,
      head: tree.head,
      files: [{ path: "shared.txt", status: "M" }],
      diff: tree.diff,
      cursor: 0,
      next_cursor: 200,
    };
  }

  async mergeWorktree(name, input) {
    this.closedTrees = this.closedTrees ?? new Map();
    if (this.closedTrees.get(name) === "abandon") throw new KernelRequestError(409, "worktree_closed", "This worktree was already abandoned.");
    const files = this.mergeConflicts?.[name];
    if (files) throw new KernelRequestError(409, "worktree_merge_conflict", "The worktree conflicts with " + input.target + ".", { files });
    this.merges = this.merges ?? [];
    this.merges.push({ name, ...input });
    this.closedTrees.set(name, "merge");
    return { merged: true, head: input.expected_head };
  }

  async abandonWorktree(name, input) {
    this.closedTrees = this.closedTrees ?? new Map();
    if (this.closedTrees.get(name) === "merge") throw new KernelRequestError(409, "worktree_closed", "This worktree was already merged.");
    this.abandons = this.abandons ?? [];
    this.abandons.push({ name, ...input });
    this.closedTrees.set(name, "abandon");
    return { abandoned: true };
  }

  async getRun(runId) {
    this.runReads.push(runId);
    const run = this.runs.get(runId);
    if (!run) {
      const error = new Error("missing");
      error.httpStatus = 404;
      error.code = "not_found";
      throw error;
    }
    return run;
  }

  async stopRun(runId) {
    await this.gate("stop");
    this.stops.push(runId);
    const run = await this.getRun(runId);
    if (this.leaveStopRunning) {
      run.remote_stop = "requested";
      return run;
    }
    run.status = "cancelled";
    run.remote_stop = run.executor_id === "inst-b" ? "requested" : "unsupported";
    return run;
  }

  async steerRun(runId, input) {
    this.inputs.push({ runId, ...input });
    return { status: this.steerStatus };
  }

  async getInput(runId, clientRequestId) {
    const found = this.inputs.find((item) => item.runId === runId && item.clientRequestId === clientRequestId);
    return found ? { status: this.steerStatus } : null;
  }

  async answerRun(runId, input) {
    await this.gate("answer");
    this.answers.push({ runId, input });
    if (this.answerError) {
      const error = this.answerError;
      this.answerError = null;
      throw error;
    }
    if (input.callId) this.settleCall(runId, input.callId);
    if (input.quiet) {
      this.deliveryLog = this.deliveryLog.map((delivery) => delivery.run_id === runId
        ? { ...delivery, disposition: "quiet", body: null, result_kind: "quiet" }
        : delivery);
    }
    return { status: "accepted" };
  }

  settleCall(runId, callId) {
    this.externalCalls = this.externalCalls.filter((call) => call.call_id !== callId);
    const run = this.runs.get(runId);
    if (!run) return;
    run.pending_calls = (run.pending_calls ?? []).filter((call) => call.call_id !== callId);
    if (run.pending_calls.length === 0 && run.status === "waiting_human" && (run.questions ?? []).length === 0) {
      run.status = "running";
      this.statusMoves.add(runId);
    }
  }

  async listClientCalls() {
    const pending = [...this.runs.values()].flatMap((run) => run.pending_calls ?? []);
    return [...pending, ...this.externalCalls];
  }

  pushExternalCall(runId, name, args, destinationId) {
    this.callSeq = (this.callSeq ?? 0) + 1;
    const call = {
      call_id: `call-${this.callSeq}`,
      run_id: runId,
      name,
      arguments: args,
      created_at: "2026-12-24T00:00:00.000Z",
      ...(destinationId ? { destination_id: destinationId } : {}),
    };
    this.externalCalls.push(call);
    return call;
  }

  pending(runId, name, args) {
    const run = this.runs.get(runId);
    this.callSeq = (this.callSeq ?? 0) + 1;
    const call = {
      call_id: `call-${this.callSeq}`,
      run_id: runId,
      name,
      arguments: args,
      created_at: "2026-12-24T00:00:00.000Z",
    };
    run.status = "waiting_human";
    run.pending_calls = [...(run.pending_calls ?? []), call];
    this.statusMoves.add(runId);
    return call;
  }

  async getAnswer() {
    return this.answerReceipt ?? null;
  }

  async sendReply(input) {
    await this.gate("send");
    if (this.failNextSend) {
      const error = this.failNextSend;
      this.failNextSend = null;
      throw error;
    }
    const prior = this.replies.find((item) => item.clientRequestId === input.clientRequestId);
    if (prior) return { accepted: true };
    this.replies.push(input);
    if (this.loseNextSend) {
      this.loseNextSend = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
    return { accepted: true };
  }

  async listAddresses() {
    if (this.failNextAddressList) {
      const error = this.failNextAddressList;
      this.failNextAddressList = null;
      throw error;
    }
    return this.addresses ?? [];
  }

  async sendAddressMessage(input) {
    this.addressSends = this.addressSends ?? [];
    if (this.failNextAddressSend) {
      const error = this.failNextAddressSend;
      this.failNextAddressSend = null;
      throw error;
    }
    const prior = this.addressSends.find((item) => item.clientRequestId === input.clientRequestId);
    if (prior) return prior.receipt;
    const receipt = this.nextAddressReceipt ?? { status: "accepted", client_request_id: input.clientRequestId, address_id: input.addressId };
    this.nextAddressReceipt = null;
    this.addressSends.push({ ...input, receipt });
    return receipt;
  }

  async getAddressReceipt(clientRequestId) {
    if (this.failNextAddressReceipt) {
      const error = this.failNextAddressReceipt;
      this.failNextAddressReceipt = null;
      throw error;
    }
    const prior = (this.addressSends ?? []).find((item) => item.clientRequestId === clientRequestId);
    return prior ? prior.receipt : { status: "missing", client_request_id: clientRequestId, address_id: "" };
  }

  complete(runId, summary) {
    const run = this.runs.get(runId);
    run.status = "completed";
    run.summary = summary;
    run.questions = [];
    run.pending_calls = [];
    this.statusMoves.add(runId);
  }

  setQuestions(runId, questions) {
    this.runs.get(runId).questions = questions;
  }
}

it("rejects a writable address directory that is not a list", async () => {
  const { createServer } = require("node:http");
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.method === "GET" && request.url === "/v1/me/addresses") {
      response.end(JSON.stringify({}));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: { code: "missing", message: "missing" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const kernel = createHttpKernel({
      origin: `http://127.0.0.1:${server.address().port}`,
      personalKey: "key",
    });
    await assert.rejects(() => kernel.listAddresses(), (error) => error.code === "invalid_directory");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

it("rejects a writable address directory that contains an unreadable row", async () => {
  const { createServer } = require("node:http");
  const server = createServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.method === "GET" && request.url === "/v1/me/addresses") {
      response.end(JSON.stringify({ addresses: [{ id: "dsh:sess-a" }] }));
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: { code: "missing", message: "missing" } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const kernel = createHttpKernel({
      origin: `http://127.0.0.1:${server.address().port}`,
      personalKey: "key",
    });
    await assert.rejects(() => kernel.listAddresses(), (error) => error.code === "invalid_directory");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
