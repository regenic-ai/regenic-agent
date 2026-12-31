// Explicit opt-in. Uses the installed Core, never substitutes or fakes executors.
const assert = require("node:assert/strict");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { PersonalAgent } = require("../dist/agent");
const { createHttpKernel } = require("../dist/kernel");

async function main() {
  const { REGENIC_API_ORIGIN: origin, REGENIC_PERSONAL_API_KEY: personalKey } = process.env;
  assert(origin && personalKey, "需要 Core API 地址和个人访问凭据");
  const [dsh = "dsh", codex = "codex", claude = "claude"] = process.argv.slice(2);
  const dual = process.env.REGENIC_DUAL === "1";
  const ids = dual ? [dsh, codex] : [dsh, codex, claude];
  const target = dual ? codex : claude;
  assert.equal(new Set(ids).size, ids.length);
  const kernel = createHttpKernel({ origin, personalKey });
  let agent;
  try {
    const catalog = await kernel.listExecutors();
    const missing = ids.filter((id) => !catalog.some((e) => e.interactive && e.id === id));
    assert(!missing.length, "未注册可交互执行器 " + missing.join(", "));
    assert(catalog.find((e) => e.id === dsh).steer, "DSH 未声明 steer");
    if (process.env.REGENIC_LIVE !== "1") return console.log("执行器预检通过，未创建任务");
    const dataDir = mkdtempSync(join(tmpdir(), "group-live-"));
    console.log("临时数据目录", dataDir);
    agent = new PersonalAgent({ kernel, dataDir });
    await agent.start();
    const id = await agent.createGroup({
      goal: "复核三个批次。最终逐项列出批次标记、成功数和百分比。仅使用给定合成数据，不调用工具。",
      executor_id: codex,
      conversation_id: "c-live",
      client_request_id: crypto.randomUUID(),
      steps: [
        [dsh, "甲 80 项失败 12 项"],
        [codex, "乙 60 项失败 9 项"],
        [dsh, "丙 50 项失败 5 项"],
      ].map(([executor_id, line]) => ({ executor_id, instruction: line + "。给出通过率、算式和批次标记。" })),
    });
    const group = () => agent.snapshot().task_groups.find((g) => g.id === id);
    const act = (g, s, action, extra) =>
      agent.submitGroupAction(id, {
        action,
        client_request_id: crypto.randomUUID(),
        expected_version: g.version,
        step_key: s.key,
        expected_task_id: s.task_id,
        expected_run_id: s.run_id,
        ...extra,
      });
    let g = group();
    assert.equal(g.steps[2].state, "queued");
    await act(g, g.steps[2], "reroute", { executor_id: target });
    let sent = false,
      concurrent = false,
      previous = "";
    for (let i = 0; i < 300; i++) {
      await agent.poll();
      g = group();
      const states = [g.phase, ...g.steps.map((s) => s.executor_id + " " + s.state)].join(" | ");
      if (previous !== states) console.log(states);
      previous = states;
      const [a, b, c, report] = g.steps;
      concurrent ||= a.state === "running" && b.state === "running";
      if (!sent && a.state === "running" && a.run_id) {
        await act(g, a, "steer", { text: "在答案最后另起一行写入唯一标记 VERIFY-A6。" });
        sent = true;
      }
      if (g.phase === "delivered") {
        assert.equal(c.executor_id, target);
        assert.equal(report.executor_id, codex);
        assert.ok(["revised", "delivered"].includes(a.control?.state));
        assert.match(a.text, /VERIFY-A6/);
        assert.match(report.text, /VERIFY-A6/);
        assert(concurrent, "未观察到并发运行");
        for (const [step, value] of [
          [a, "85%"],
          [b, "85%"],
          [c, "90%"],
        ]) {
          assert(step.run_id && step.text?.includes(value));
          assert(report.text.includes(value));
        }
        const answers = agent.snapshot().bubbles.filter((b) => b.id === "group-answer-" + id);
        assert.equal(answers.length, 1);
        assert.equal(answers[0].conversation_id, "c-live");
        return console.log(ids.join(" + "), "均已返回，已核对修订标记和原会话交付");
      }
      if (["needs_decision", "stopped", "partial"].includes(g.phase)) throw Error("未完整交付");
      await delay(1000);
    }
    throw Error("等待超时，请检查 Core 中的活动运行");
  } finally {
    agent?.close();
    kernel.close();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
