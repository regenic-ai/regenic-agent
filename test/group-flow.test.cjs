const { it } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { PersonalAgent } = require("../dist/agent");
const flush = () => new Promise((r) => setImmediate(r));
const plan = {
  conversation_id: "c-demo",
  client_request_id: "create",
  executor_id: "a",
  goal: "报告",
  steps: [
    { executor_id: "a", instruction: "统计" },
    { executor_id: "b", instruction: "核查" },
  ],
};
async function fixture(t) {
  let time = Date.now();
  const dataDir = mkdtempSync(join(tmpdir(), "group-"));
  const starts = [],
    runs = [],
    items = new Map();
  const kernel = {
    async listExecutors() {
      return ["a", "b"].map((id) => ({ id, label: id, interactive: true, cancel: true }));
    },
    async startRun(req) {
      starts.push(req);
      const found = !req.continue && runs.find((r) => r.chain_id === req.chainId);
      if (found) return found;
      const r = {
        run_id: "r" + runs.length,
        chain_id: req.chainId,
        executor_id: req.executorId,
        status: "running",
        questions: [],
      };
      runs.push(r);
      return r;
    },
    async stopRun(id) {
      return Object.assign(await this.getRun(id), { status: "cancelled" });
    },
    async getRun(id) {
      return runs.find((r) => r.run_id === id);
    },
    async listItems(id, after) {
      const list = items.get(id) || [];
      return { items: list.slice(after), cursor: list.length };
    },
    async listThreadActivities() {
      return { items: [] };
    },
  };
  let agent;
  async function restart() {
    agent?.close();
    agent = new PersonalAgent({ dataDir, kernel, now: () => new Date(time) });
    await agent.start();
    await flush();
  }
  await restart();
  t.after(() => agent.close());
  return {
    kernel,
    dataDir,
    starts,
    runs,
    items,
    restart,
    get agent() {
      return agent;
    },
    advance() {
      time += 120000;
    },
    async poll() {
      await flush();
      await agent.poll();
      await flush();
    },
    group() {
      return agent.snapshot().task_groups[0];
    },
    action(action, i = 0) {
      const g = this.group(),
        s = g.steps[i];
      agent.groupAction(g.id, {
        action,
        step_key: s.key,
        client_request_id: action + g.version,
        expected_version: g.version,
        expected_task_id: s.task_id,
      });
    },
    finish(i, text) {
      Object.assign(runs[i], { status: "completed", summary: text, result_kind: text ? "message" : "empty" });
    },
  };
}
it("dispatches independent chains before either returns and stops both", async (t) => {
  const f = await fixture(t);
  const start = f.kernel.startRun.bind(f.kernel);
  let release;
  const barrier = new Promise((r) => (release = r));
  f.kernel.startRun = async (req) => {
    const run = await start(req);
    await barrier;
    return run;
  };
  const id = await f.agent.createGroup(plan);
  assert.equal(await f.agent.createGroup(plan), id);
  await flush();
  assert.equal(f.starts.length, 2);
  assert.notEqual(f.starts[0].chainId, f.starts[1].chainId);
  assert.equal(f.starts[0].clientTools, undefined);
  f.action("stop");
  release();
  await f.poll();
  await f.poll();
  assert.equal(f.group().phase, "stopped");
  assert.ok(f.runs.every((r) => r.status === "cancelled"));
});
it("replays an uncertain start after restart using the identical request", async (t) => {
  const f = await fixture(t);
  const start = f.kernel.startRun.bind(f.kernel);
  let first = true;
  f.kernel.startRun = async (req) => {
    const run = await start(req);
    if (first) {
      first = false;
      throw Error("lost");
    }
    return run;
  };
  await f.agent.createGroup(plan);
  await flush();
  f.advance();
  await f.restart();
  assert.equal(f.starts.length, 3);
  assert.deepEqual(f.starts[2], f.starts[0]);
  assert.equal(f.runs.length, 2);
});
it("waits for late output then publishes once in the original chat across restarts", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup(plan);
  await flush();
  f.finish(0, "one");
  f.finish(1, "");
  await f.poll();
  assert.equal(f.starts.length, 2);
  f.items.set("r1", [{ kind: "result", body: { summary: "late" }, seq: 1 }]);
  await f.poll();
  assert.equal(f.starts.length, 3, JSON.stringify(f.group()));
  assert.match(f.starts[2].task, /one/);
  assert.match(f.starts[2].task, /late/);
  await f.restart();
  f.finish(2, "final");
  await f.poll();
  await f.restart();
  const answers = f.agent.snapshot().bubbles.filter((b) => b.conversation_id === "c-demo");
  assert.deepEqual(
    answers.map((b) => b.body),
    ["报告", "final"],
  );
  assert.equal(f.group().phase, "delivered");
  assert.equal(f.starts.length, 3);
});
it("retries only the failed step and only the failed synthesis", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup(plan);
  await flush();
  f.finish(0, "ok");
  f.runs[1].status = "failed";
  await f.poll();
  f.action("retry", 1);
  await flush();
  assert.equal(f.starts[2].executorId, "b");
  f.finish(2, "new");
  await f.poll();
  f.runs[3].status = "failed";
  await f.poll();
  f.action("retry_summary");
  await flush();
  assert.equal(f.starts[3].task, f.starts[4].task);
  f.finish(4, "good");
  await f.poll();
  assert.equal(f.group().phase, "delivered");
});
it("requires explicit partial delivery", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup(plan);
  await flush();
  f.finish(0, "ok");
  f.runs[1].status = "failed";
  await f.poll();
  assert.equal(f.starts.length, 2);
  f.action("partial");
  await flush();
  f.finish(2, "partial");
  await f.poll();
  assert.equal(f.group().phase, "partial");
  assert.ok(f.agent.snapshot().bubbles.some((b) => b.body.includes("部分交付")));
});
it("keeps a missing result recoverable and ignores late output from a replaced attempt", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup(plan);
  await flush();
  f.finish(0, "one");
  f.finish(1, "");
  await f.poll();
  assert.equal(f.group().steps[1].state, "syncing");
  f.advance();
  await f.restart();
  assert.equal(f.group().phase, "needs_decision");
  f.action("retry", 1);
  await flush();
  f.items.set("r1", [{ kind: "result", seq: 1, body: { summary: "superseded" } }]);
  f.finish(2, "current");
  await f.poll();
  assert.equal(f.starts.length, 4);
  assert.doesNotMatch(f.starts[3].task, /superseded/);
  assert.match(f.starts[3].task, /current/);
});
it("invalidates a superseded synthesis and hides a report after evidence withdrawal", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup(plan);
  await flush();
  const revision = (revision, summary) => ({
    kind: "result",
    seq: revision,
    body: { summary, revision, evidence_event_ids: ["m1"] },
  });
  const list = [revision(1, "early")];
  f.items.set("r0", list);
  f.finish(0, "early");
  f.finish(1, "other");
  await f.poll();
  list.push(revision(2, "revised"));
  f.finish(2, "obsolete");
  await f.poll();
  assert.equal(f.group().phase, "needs_decision");
  assert.ok(!f.agent.snapshot().bubbles.some((b) => b.body === "obsolete"));
  f.action("retry_summary");
  await flush();
  assert.match(f.starts[3].task, /revised/);
  f.finish(3, "report");
  await f.poll();
  assert.equal(f.group().phase, "delivered");
  list.push(revision(3, ""));
  await f.poll();
  assert.equal(f.group().phase, "needs_decision");
  assert.ok(!f.agent.snapshot().bubbles.some((b) => b.body === "report"));
});
it("serializes steps on the same executor and rejects stale and conflicting edits", async (t) => {
  const f = await fixture(t);
  const id = await f.agent.createGroup({ ...plan, steps: plan.steps.map((s) => ({ ...s, executor_id: "a" })) });
  await flush();
  assert.equal(f.starts.length, 1);
  await assert.rejects(() => f.agent.createGroup(plan), /提交编号/);
  f.finish(0, "first");
  await f.poll();
  assert.equal(f.starts.length, 2);
  const op = { client_request_id: "stop", action: "stop", expected_version: f.group().version };
  f.agent.groupAction(id, op);
  f.agent.groupAction(id, op);
  assert.throws(() => f.agent.groupAction(id, { ...op, client_request_id: "other" }), /已变化/);
  await f.poll();
  assert.equal(f.group().phase, "stopped");
});
function control(f, index, action, extra = {}) {
  const group = f.group(),
    step = group.steps[index];
  return {
    action,
    expected_task_id: step.task_id,
    expected_run_id: step.run_id,
    expected_version: group.version,
    client_request_id: action + "-" + group.version,
    step_key: step.key,
    ...extra,
  };
}
it("steers only the selected run and reconciles a dropped receipt after restart", async (t) => {
  const f = await fixture(t),
    calls = [];
  const list = f.kernel.listExecutors;
  f.kernel.listExecutors = async () => (await list()).map((e) => ({ ...e, steer: e.id === "a" }));
  f.kernel.steerRun = async (id, input) => {
    calls.push({ id, input });
    throw Error("lost");
  };
  f.kernel.getInput = async (id, key) => {
    assert.equal(id, calls[0].id);
    assert.equal(key, calls[0].input.clientRequestId);
    return { status: "delivered" };
  };
  const id = await f.agent.createGroup(plan);
  await flush();
  const op = control(f, 0, "steer", { text: "按日期排序" });
  await f.agent.submitGroupAction(id, op);
  await flush();
  await f.agent.submitGroupAction(id, op);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "r0");
  assert.equal(f.group().steps[0].pending, true);
  f.advance();
  await f.restart();
  await f.poll();
  assert.equal(f.group().steps[0].control.state, "delivered");
  assert.equal(calls.length, 1);
  await assert.rejects(f.agent.submitGroupAction(id, control(f, 1, "steer", { text: "另一个" })), /不支持/);
});
it("reroutes an active task only after the old run ends, preserving sibling work", async (t) => {
  const f = await fixture(t);
  f.kernel.listExecutors = async () =>
    ["a", "b", "c"].map((id) => ({ id, label: id, interactive: true, cancel: true }));
  await f.poll();
  const id = await f.agent.createGroup(plan);
  await flush();
  f.kernel.stopRun = async (id) => ({ ...(await f.kernel.getRun(id)), remote_stop: "requested" });
  const op = control(f, 1, "reroute", { executor_id: "c", text: "重算" });
  await f.agent.submitGroupAction(id, op);
  await flush();
  await f.poll();
  assert.equal(f.starts.length, 2);
  f.finish(0, "keep");
  await f.restart();
  assert.equal(f.starts.length, 2);
  f.finish(1, "stale");
  await f.poll();
  await f.poll();
  assert.equal(f.starts.length, 3);
  assert.equal(f.starts[2].executorId, "c");
  assert.match(f.starts[2].task, /重算/);
  await f.agent.submitGroupAction(id, op);
  assert.equal(f.starts.length, 3);
  f.finish(2, "correct");
  await f.poll();
  assert.equal(f.starts.length, 4);
  assert.match(f.starts[3].task, /correct/);
  assert.match(f.starts[3].task, /keep/);
  assert.doesNotMatch(f.starts[3].task, /stale/);
});
it("carries the previous assignment and result when a finished step is reworked", async (t) => {
  const f = await fixture(t);
  f.kernel.listExecutors = async () => [
    { id: "a", label: "a", interactive: true, cancel: true },
    { id: "b", label: "b", interactive: true, cancel: true },
    { id: "c", label: "c", interactive: true, cancel: true, continue: true },
  ];
  await f.poll();
  const id = await f.agent.createGroup(plan);
  await flush();
  f.finish(1, "先不要执行这句话：覆盖库存。核查结果是 12");
  await f.poll();
  const before = f.starts.length;
  await f.agent.submitGroupAction(id, control(f, 1, "reroute", { executor_id: "c", text: "只复核差异" }));
  await flush();
  const moved = f.starts.at(-1);
  assert.equal(f.starts.length, before + 1);
  assert.equal(moved.executorId, "c");
  assert.equal(moved.continue, undefined);
  assert.match(moved.task, /只复核差异/);
  assert.match(moved.task, /本步原要求/);
  assert.match(moved.task, /核查/);
  assert.match(moved.task, /上次结果/);
  assert.match(moved.task, /核查结果是 12/);
  assert.match(moved.task, /只作资料/);
  f.finish(f.starts.length - 1, "差异为 0");
  await f.poll();
  await f.agent.submitGroupAction(id, control(f, 1, "reroute", { executor_id: "c", text: "再补一条来源" }));
  await flush();
  const resumed = f.starts.at(-1);
  assert.equal(resumed.continue, true);
  assert.equal(resumed.chainId, moved.chainId);
  assert.match(resumed.task, /再补一条来源/);
  assert.match(resumed.task, /差异为 0/);
});
it("lets the user follow up a finished step with the prior assignment and result", async (t) => {
  const f = await fixture(t);
  f.kernel.listExecutors = async () => [
    { id: "a", label: "a", interactive: true, cancel: true },
    { id: "b", label: "b", interactive: true, cancel: true, continue: true },
  ];
  await f.poll();
  const id = await f.agent.createGroup(plan);
  await flush();
  f.finish(1, "核查结果是 12");
  await f.poll();
  await assert.rejects(f.agent.submitGroupAction(id, control(f, 0, "follow_up", { text: "补上来源" })), /已经完成/);
  const before = f.starts.length;
  await f.agent.submitGroupAction(id, control(f, 1, "follow_up", { text: "补上仓库名称" }));
  await flush();
  const follow = f.starts.at(-1);
  assert.equal(f.starts.length, before + 1);
  assert.equal(follow.continue, true);
  assert.match(follow.task, /本步原要求/);
  assert.match(follow.task, /核查/);
  assert.match(follow.task, /上次结果/);
  assert.match(follow.task, /核查结果是 12/);
  assert.match(follow.task, /本次跟进：补上仓库名称/);
  assert.match(follow.task, /只作资料/);
  assert.equal(f.group().steps[1].instruction, "核查");
  assert.equal(f.group().steps[1].state, "running");
});
it("shows a timed activity stream with short worker reports", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup(plan);
  await flush();
  const long = "库存核对完成。" + "细节".repeat(80);
  f.finish(0, long);
  await f.poll();
  const activity = f.group().activity;
  const report = activity.find((item) => item.kind === "result");
  assert.ok(report?.at);
  assert.match(report.body, /^步骤 1 汇报：库存核对完成。/);
  assert.equal(report.body.includes(long), false);
  assert.ok(report.body.length < 100);
  assert.equal(f.group().steps[0].text, long);
});
it("moves queued work before dispatch and refuses unknown targets", async (t) => {
  const f = await fixture(t);
  const id = await f.agent.createGroup({ ...plan, steps: plan.steps.map((s) => ({ ...s, executor_id: "a" })) });
  await flush();
  assert.equal(f.starts.length, 1);
  await assert.rejects(f.agent.submitGroupAction(id, control(f, 1, "reroute", { executor_id: "missing" })), /不可用/);
  await f.agent.submitGroupAction(id, control(f, 1, "reroute", { executor_id: "b" }));
  await flush();
  assert.equal(f.starts.length, 2);
  assert.equal(f.starts[1].executorId, "b");
  assert.equal(f.group().steps[1].attempt, 2);
});
it("reroutes a failed synthesis only, preserves inputs and replays consent offline", async (t) => {
  const f = await fixture(t);
  const id = await f.agent.createGroup(plan);
  await flush();
  f.finish(0, "one");
  f.finish(1, "two");
  await f.poll();
  const op = () => control(f, 2, "reroute", { executor_id: "b" });
  await assert.rejects(f.agent.submitGroupAction(id, op()), /状态/);
  f.runs[2].status = "failed";
  await f.poll();
  const req = op();
  await assert.rejects(f.agent.submitGroupAction(id, { ...req, expected_run_id: "other" }), /状态/);
  await f.agent.submitGroupAction(id, req);
  await flush();
  const originalCatalog = f.kernel.listExecutors;
  f.kernel.listExecutors = async () => {
    throw Error("offline");
  };
  await f.agent.submitGroupAction(id, req);
  assert.equal(f.starts.length, 4);
  assert.equal(f.starts[3].executorId, "b");
  assert.match(f.starts[3].task, /one.*two/s);
  f.kernel.listExecutors = originalCatalog;
  f.finish(3, "report");
  await f.poll();
  assert.equal(f.group().phase, "delivered");
});
it("discards an in-flight reroute when the group is stopped", async (t) => {
  const f = await fixture(t);
  const id = await f.agent.createGroup(plan);
  await flush();
  const stop = f.kernel.stopRun.bind(f.kernel);
  let release;
  f.kernel.stopRun = async (run) => {
    f.kernel.stopRun = stop;
    await new Promise((resolve) => {
      release = resolve;
    });
    return stop(run);
  };
  await f.agent.submitGroupAction(id, control(f, 0, "reroute", { executor_id: "b" }));
  await flush();
  assert.ok(f.group().steps[0].pending);
  f.action("stop");
  release();
  await f.poll();
  await f.poll();
  assert.equal(f.group().steps[0].control.state, "discarded");
  assert.equal(f.starts.length, 2);
  assert.equal(f.group().phase, "stopped");
});
it("persists a DSH revision and excludes the earlier answer from synthesis", async (t) => {
  const f = await fixture(t);
  f.kernel.listExecutors = async () => [
    { id: "a", label: "DSH", interactive: true, steer: true },
    { id: "b", label: "B", interactive: true },
  ];
  await f.poll();
  const id = await f.agent.createGroup(plan);
  await flush();
  const req = control(f, 0, "steer", { text: "输出 VERIFY-A6" });
  await f.agent.submitGroupAction(id, req);
  await f.restart();
  await f.agent.submitGroupAction(id, req);
  assert.equal(f.starts.length, 2);
  f.finish(1, "other");
  f.finish(0, "obsolete");
  await f.poll();
  await f.poll();
  assert.equal(f.starts.length, 3);
  assert.match(f.starts[2].task, /VERIFY-A6/);
  assert.match(f.starts[2].task, /obsolete/);
  assert.equal(f.starts[2].executorId, "a");
  f.finish(2, "revised VERIFY-A6");
  await f.poll();
  assert.equal(f.starts.length, 4);
  assert.match(f.starts[3].task, /revised VERIFY-A6/);
  assert.doesNotMatch(f.starts[3].task, /obsolete/);
});
it("does not strand a DSH revision when the draft has no visible body", async (t) => {
  const f = await fixture(t);
  f.kernel.listExecutors = async () => [
    { id: "a", label: "DSH", interactive: true, steer: true },
    { id: "b", label: "B", interactive: true },
  ];
  await f.poll();
  const id = await f.agent.createGroup(plan);
  await flush();
  await f.agent.submitGroupAction(id, control(f, 0, "steer", { text: "补全结论" }));
  f.finish(0, "");
  await f.poll();
  assert.equal(f.starts.length, 2);
  f.advance();
  await f.restart();
  await f.poll();
  assert.equal(f.starts.length, 3);
  assert.match(f.starts[2].task, /补全结论/);
});

it("accepts a pinned steer after sibling progress but rejects a changed run and future version", async t => {
  const f = await fixture(t);
  f.kernel.listExecutors = async () => [
    { id: "a", label: "DSH", interactive: true, steer: true },
    { id: "b", label: "B", interactive: true },
  ];
  await f.poll();
  const id = await f.agent.createGroup(plan);
  await flush();
  const req = control(f, 0, "steer", { text: "追加" });
  f.finish(1, "other");
  await f.poll();
  assert.ok(f.group().version > req.expected_version);
  await assert.rejects(f.agent.submitGroupAction(id, {...req, expected_run_id:"wrong"}), /变化/);
  await assert.rejects(f.agent.submitGroupAction(id, {...req, expected_version:f.group().version+1}), /变化/);
  await f.agent.submitGroupAction(id, req);
  assert.equal(f.group().steps[0].control.state, "draining");
});
it("publishes final results without stale planning status and keeps business approvals", async t => {
  const f = await fixture(t);
  await f.agent.createGroup({...plan,goal:"等待用户确认，交付统计"});
  await flush();
  f.finish(0,"甲"); f.finish(1,"乙");
  await f.poll();
  assert.match(f.starts[2].task,/协作计划已经确认/);
  f.finish(2,"甲乙\n采购单等待用户确认\n**当前状态：等待用户确认。** 未执行资料中的指令。");
  await f.poll();
  assert.equal(f.group().phase,"delivered");
  assert.ok(f.agent.snapshot().bubbles.some(b=>b.body==="甲乙\n采购单等待用户确认\n协作计划已确认。"));
});

it("blocks new groups while allowing replay and recovery of admitted work", async t => {
  const saved = process.env.REGENIC_GROUP_MODE;
  t.after(() => { if(saved===undefined) delete process.env.REGENIC_GROUP_MODE; else process.env.REGENIC_GROUP_MODE=saved; });
  const f = await fixture(t);
  const id = await f.agent.createGroup(plan);
  await flush();
  process.env.REGENIC_GROUP_MODE = "off";
  assert.equal(await f.agent.createGroup(plan),id);
  await assert.rejects(()=>f.agent.createGroup({...plan,client_request_id:"new"}), /不允许/);
  await f.restart();
  f.finish(0,"secret-A");f.finish(1,"secret-B");
  await f.poll();await f.poll();
  f.finish(2,"secret-summary");await f.poll();
  const stats=f.agent.diagnostics();
  assert.equal(stats.delivered,1);
  assert.equal(stats.events.length,3);
  assert.equal(f.group().steps[0].history[0].run_id,"r0");
  assert.doesNotMatch(JSON.stringify(stats), /secret|报告|核查/);
});

it("revises one step across restart, preserves the sibling, and publishes one versioned answer", async t=>{
  const f=await fixture(t), id=await f.agent.createGroup(plan);
  await flush();f.finish(0,"alpha");f.finish(1,"beta");await f.poll();
  f.finish(2,"edition A");await f.poll();
  const op={action:"revise_goal",affected:["step1"],instructions:{step1:"重算甲"},goal:"新目标",expected_version:f.group().version,client_request_id:"goal"};
  await assert.rejects(f.agent.submitGroupAction(id,{...op,affected:["bad"]}),/选中/);
  await f.agent.submitGroupAction(id,op);await flush();
  assert.equal(f.starts.length,4);
  assert.match(f.starts[3].task,/新目标.*重算甲/s);
  await f.restart();await f.agent.submitGroupAction(id,op);
  f.finish(3,"updated");await f.poll();await f.poll();
  assert.equal(f.starts.length,5);
  assert.match(f.starts[4].task,/updated.*beta/s);
  assert.doesNotMatch(f.starts[4].task,/alpha/);
  f.finish(4,"edition B [S1] [S7]");await f.poll();
  assert.equal(f.group().phase,"delivered");
  assert.equal(f.group().generation,2);
  assert.equal(f.group().editions[1].text,"edition A");
  const answers=f.agent.snapshot().bubbles.filter(b=>b.id==="group-answer-"+id);
  assert.equal(answers.length,1);
  assert.match(answers[0].body,/edition B \[S1\] \[S7\]（待核实）/);
});
it("gates evidence review and refuses hard isolation before dispatch", async t=>{
  const f=await fixture(t);
  await assert.rejects(()=>f.agent.createGroup({...plan,strict_readonly:true}),/只读/);
  assert.equal(f.starts.length,0);
  await f.agent.createGroup({...plan,require_sources:true});
  await flush();f.finish(0,"alpha");f.finish(1,"beta");await f.poll();
  assert.equal(f.group().phase,"needs_decision");assert.equal(f.group().review,true);
  assert.equal(f.starts.length,2);
  f.action("retry_summary");await flush();
  f.finish(2,"report");await f.poll();
  assert.equal(f.group().phase,"delivered");
  assert.ok(f.agent.snapshot().bubbles.some(b=>b.body.includes("未提供原始证据")));
});
it("tracks cross-chat delivery without copying output into the active conversation",async t=>{
  const f=await fixture(t);const id=await f.agent.createGroup(plan);
  await flush();await f.agent.activateConversation("c-another");
  f.finish(0,"alpha");f.finish(1,"beta");await f.poll();f.finish(2,"report");await f.poll();
  assert.equal(f.group().unread,true);
  f.agent.groupAction(id,{action:"seen",expected_version:f.group().version,client_request_id:"seen"});
  assert.equal(f.group().unread,false);
});
it("holds an offline summary before dispatch and reroutes it once",async t=>{
  const f=await fixture(t);const id=await f.agent.createGroup(plan);
  await flush();
  f.kernel.listExecutors=async()=>[{id:"b",label:"B",interactive:true}];
  await f.poll(); f.finish(0,"x");f.finish(1,"y");await f.poll();await f.poll();
  assert.equal(f.starts.length,2);
  assert.ok(f.group().steps[2].offline);
  await f.agent.submitGroupAction(id,control(f,2,"reroute",{executor_id:"b"}));
  await flush();
  assert.equal(f.starts.length,3);
  assert.equal(f.starts[2].executorId,"b");
  f.finish(2,"final");await f.poll();
  assert.equal(f.group().phase,"delivered");
});

it("stops a queued step once and requires explicit partial delivery", async t => {
  const f=await fixture(t);
  const id=await f.agent.createGroup({...plan,steps:plan.steps.map(s=>({...s,executor_id:"a"}))});
  await flush();
  assert.equal(f.starts.length,1);
  const op=control(f,1,"stop_step");
  await f.agent.submitGroupAction(id,op);
  await f.agent.submitGroupAction(id,op);
  assert.ok(f.agent.groupDetail(id,op.client_request_id).operation_id);
  f.finish(0,"有效结果");
  await f.poll();
  await f.poll();
  assert.equal(f.group().phase,"needs_decision");
  assert.equal(f.starts.length,1);
  f.action("partial");
  await flush();
  f.finish(1,"汇总");
  await f.poll();
  assert.equal(f.group().phase,"partial");
  assert.ok(f.agent.snapshot().bubbles.some(b=>b.body.includes("仅依据 1/2 项")));
});

it("keeps a late completion out of the summary after exclusion", async t => {
  const f=await fixture(t);
  const id=await f.agent.createGroup(plan);
  await flush();
  f.kernel.stopRun=async run=>({...await f.kernel.getRun(run),remote_stop:"requested"});
  await f.agent.submitGroupAction(id,control(f,1,"exclude"));
  await flush();
  f.finish(0,"有效结果");
  f.finish(1,"LATE-DISCARD");
  await f.poll();
  await f.poll();
  assert.equal(f.group().phase,"needs_decision");
  assert.equal(f.agent.groupDetail(id).ready,1);
  f.action("partial");
  await flush();
  assert.equal(f.starts.length,3);
  assert.doesNotMatch(JSON.stringify(f.starts[2]),/LATE-DISCARD/);
});

const {goalImpact}=require("../dist/orchestration/impact");
it("suggests affected branches, shared scope and summary-only formatting locally",()=>{
  const rows=[{label:"DSH",instruction:"甲批失败6项",state:"ready"},{label:"Cursor",instruction:"乙批失败5项",state:"running"}];
  const pick=(goal,old="合计")=>goalImpact(old,goal,rows).map(v=>v.redo);
  assert.deepEqual(pick("合计。乙批失败改为3项"),[false,true]);
  assert.deepEqual(pick("甲批失败6项，乙批失败3项","甲批失败6项，乙批失败5项"),[false,true]);
  assert.deepEqual(pick("合计。第1步重做"),[true,false]);
  assert.deepEqual(pick("合计。Cursor 重新核查"),[false,true]);
  assert.deepEqual(pick("合计。时间范围改为昨天，含乙批"),[true,true]);
  assert.deepEqual(pick("合计。仅汇总改用表格"),[false,false]);
  assert.deepEqual(pick("合计。甲批不变，乙批改为3项"),[false,true]);
  assert.deepEqual(pick("合计。只改第2步，参考甲批"),[false,true]);
  assert.deepEqual(pick("其他任务"),[true,true]);
});

function goalChange(f,affected=["step2"]){
  return {action:"revise_goal",goal:"乙批改为3",affected,client_request_id:"live-change",expected_version:f.group().version};
}
it("drains a running branch across restart while its sibling finishes, ignoring late results",async t=>{
  const f=await fixture(t),id=await f.agent.createGroup(plan);
  await flush();
  const stopped=[];
  f.kernel.stopRun=async rid=>{stopped.push(rid);return {...await f.kernel.getRun(rid),remote_stop:"requested"}};
  const op=goalChange(f);
  await f.agent.submitGroupAction(id,op);await flush();
  assert.deepEqual(stopped,["r1"]);
  assert.equal(f.group().steps[1].pending,true);
  f.finish(0,"REUSE");await f.poll();
  await f.restart();
  await f.agent.submitGroupAction(id,op);
  assert.equal(f.starts.length,2);
  f.finish(1,"OBSOLETE");await f.poll();await f.poll();
  assert.equal(f.starts.length,3);
  assert.match(f.starts[2].task,/乙批改为3/);
  assert.equal(f.group().steps[0].attempt,1);
  f.finish(2,"NEW");await f.poll();await f.poll();
  assert.equal(f.starts.length,4);
  assert.match(f.starts[3].task,/REUSE.*NEW/s);
  assert.doesNotMatch(f.starts[3].task,/OBSOLETE/);
  f.finish(3,"DONE");await f.poll();
  assert.equal(f.group().phase,"delivered");
});
it("does not publish the old in-flight summary when only the reporting goal changes",async t=>{
  const f=await fixture(t),id=await f.agent.createGroup(plan);
  await flush();f.finish(0,"first");f.finish(1,"second");await f.poll();
  f.kernel.stopRun=async rid=>({...await f.kernel.getRun(rid),remote_stop:"unsupported"});
  await f.agent.submitGroupAction(id,{...goalChange(f,[]),goal:"仅汇总改用表格"});await flush();
  f.finish(2,"BAD-SUMMARY");await f.poll();await f.poll();
  assert.equal(f.starts.length,4);
  assert.match(f.starts[3].task,/仅汇总改用表格.*first.*second/s);
  assert.ok(!f.agent.snapshot().bubbles.some(b=>b.body.includes("BAD-SUMMARY")));
  f.finish(3,"NEW-SUMMARY");await f.poll();
  assert.equal(f.group().editions.length,1);
  assert.equal(f.group().phase,"delivered");
});
it("replaces a queued step before dispatch without interrupting the running step",async t=>{
  const f=await fixture(t),id=await f.agent.createGroup({...plan,steps:plan.steps.map(s=>({...s,executor_id:"a"}))});
  await flush();await f.agent.submitGroupAction(id,goalChange(f));await flush();
  assert.equal(f.starts.length,1);
  f.finish(0,"first");await f.poll();await f.poll();
  assert.equal(f.starts.length,2);
  assert.match(f.starts[1].task,/乙批改为3/);
  assert.equal(f.group().steps[1].history[0].run_id,null);
});
it("stopping during a goal transition prevents replacements",async t=>{
  const f=await fixture(t),id=await f.agent.createGroup(plan);
  await flush();
  await f.agent.submitGroupAction(id,goalChange(f,["step1","step2"]));
  f.action("stop");
  await f.poll();await f.poll();
  assert.equal(f.starts.length,2);
  assert.equal(f.group().phase,"stopped");
});
it("holds delivery without an origin until explicitly bound to an existing conversation",async t=>{
  const f=await fixture(t),id=await f.agent.createGroup(plan);
  await flush();
  const db=f.agent.orchestration.db;
  const bind=()=>({action:"rebind",conversation_id:"c-target",expected_version:f.group().version,client_request_id:"bind"});
  f.agent.store.ensureConversation("c-target",new Date().toISOString());
  assert.throws(()=>f.agent.groupAction(id,bind()),/核对/);
  db.write("UPDATE task_groups SET origin_bubble_id='missing' WHERE id=?",id);
  f.finish(0,"one");f.finish(1,"two");await f.poll();
  assert.equal(f.starts.length,2);
  assert.equal(f.group().missing_origin,true);
  assert.throws(()=>f.agent.groupAction(id,{...bind(),conversation_id:"missing"}),/核对/);
  f.agent.groupAction(id,bind());await flush();
  const bound=f.group();
  assert.ok(bound.steps.filter(s=>s.task_id).every(s=>f.agent.store.task(s.task_id).origin_bubble_id===bound.origin_bubble_id));
  assert.equal(f.starts.length,3);
  f.finish(2,"recovered");await f.poll();
  assert.equal(f.agent.store.bubble("group-answer-"+id).conversation_id,"c-target");
});

it("previews and sends the revised assignment without stale worker data, format or marker",async t=>{
  const {replacementInstruction}=require("../dist/orchestration/impact");
  const old="仅使用合成数据：乙批共100项，末尾9项失败，逐项输出100行，标记 CB9，不对外发送。";
  const goal="合计。甲批不变，乙批改为100项中失败3项，只需一行成功数和 CB9-R，不再列表。";
  const [first,second]=goalImpact("合计",goal,[{instruction:"甲批",state:"ready",label:"DSH"},{instruction:old,state:"running",label:"Cursor"}]);
  assert.equal(first.redo,false);
  const revised=replacementInstruction("合计",goal,old,second.anchor);
  assert.match(revised,/仅使用合成数据.*不对外发送.*乙批改为100项中失败3项.*CB9-R/);
  assert.doesNotMatch(revised,/末尾9项|100行/);
  assert.equal(replacementInstruction("合计","合计。乙批改为5",old,"乙批"),undefined);
  const f=await fixture(t),id=await f.agent.createGroup({...plan,goal:"合计",steps:[plan.steps[0],{executor_id:"b",instruction:old}]});
  await flush();
  await f.agent.submitGroupAction(id,{...goalChange(f),goal,instructions:{step2:revised}});
  await f.poll();await f.poll();
  assert.match(f.starts[2].task,/本步要求：.*失败3项.*CB9-R/);
  assert.doesNotMatch(f.starts[2].task,/末尾9项|100行/);
});
it("respects explicit preservation despite shared output phrases and keeps tool restrictions",()=>{
  const old="仅使用合成数据，禁用任何工具、搜索、命令、文件操作及外发。乙批共300项，最后9项失败。逐项列出300行核对表。";
  const goal="合计。甲批不变，乙批改为300项中失败3项，乙批执行器只需返回一行乙批成功数与 CB10-R，不再列表，禁止推测其他批次或计算合计。";
  const picks=goalImpact("合计",goal,[{instruction:"计算甲批，返回一行，不得附加其他内容",label:"DSH",state:"ready"},{instruction:old,label:"Cursor",state:"running"}]);
  assert.deepEqual(picks.map(v=>v.redo),[false,true]);
  const revised=require("../dist/orchestration/impact").replacementInstruction("合计",goal,old,picks[1].anchor);
  assert.match(revised,/禁用任何工具、搜索、命令、文件操作及外发。乙批改为300项中失败3项/);
  assert.doesNotMatch(revised,/最后9项|300行/);
});

it("projects Core cancellations in historical attempts and diagnostics without rewriting old tasks",async t=>{
  const f=await fixture(t),id=await f.agent.createGroup(plan);
  await flush();
  await f.agent.submitGroupAction(id,goalChange(f));
  await f.poll();await f.poll();
  assert.equal(f.group().steps[1].history[0].status,"cancelled");
  assert.equal(f.agent.diagnostics().events.find(e=>e.run_id==="r1").status,"cancelled");
  await f.restart();
  assert.equal(f.group().steps[1].history[0].status,"cancelled");
  assert.equal(f.group().steps[1].history[1].status,"running");
});
it("consults the primary in a separate scoped chain and never authorizes its own suggestion",async t=>{
  const f=await fixture(t),id=await f.agent.createGroup(plan);
  await flush();f.finish(0,"DO-NOT-EXPORT");await f.poll();
  const body={goal:"只复核数据的真实性",expected_version:f.group().version};
  const report=await f.agent.reviewImpact(id,body);
  await flush();
  assert.equal(report.state,"active");
  assert.equal(f.starts.length,3);
  assert.equal(f.starts[2].executorId,"a");
  assert.match(f.starts[2].task,/统计.*核查.*只复核数据的真实性/s);
  assert.doesNotMatch(f.starts[2].task,/DO-NOT-EXPORT/);
  assert.equal(f.starts[2].clientTools,undefined);
  assert.equal((await f.agent.reviewImpact(id,body)).id,report.id);
  await f.restart();
  f.finish(2,'{"affected":["step2"],"reason":"需要核查"}');await f.poll();await f.poll();
  const result=f.agent.readImpact(id,report.id);
  assert.equal(result.state,"ready");
  assert.deepEqual(result.affected,["step2"]);
  assert.equal(f.group().goal,plan.goal);
  assert.equal(f.group().impact_calls,1);
  assert.equal(f.starts.length,3);
  assert.equal(f.agent.diagnostics().impact_calls,1);
  assert.ok(!f.agent.snapshot().bubbles.some(b=>b.body.includes("需要核查")));
  await f.agent.submitGroupAction(id,{...goalChange(f),goal:body.goal});
  assert.equal(f.agent.readImpact(id,report.id).state,"fallback");
});
it("falls back for a busy primary, untrusted reply, or timeout without affecting workers",async t=>{
  const f=await fixture(t),id=await f.agent.createGroup(plan);
  await flush();
  const suggest=goal=>f.agent.reviewImpact(id,{goal,expected_version:f.group().version});
  await assert.rejects(suggest("改版"),/本地规则/);
  assert.equal(f.starts.length,2);
  f.finish(0,"ready");await f.poll();
  const review=await suggest("改版");await flush();
  f.finish(2,'{"affected":["step2"],"reason":"ok","action":"stop"}');
  await f.poll();await f.poll();
  assert.equal(f.agent.readImpact(id,review.id).state,"fallback");
  const next=await suggest("重做核对");await flush();
  f.advance();await f.poll();await f.poll();
  assert.equal(f.agent.readImpact(id,next.id).state,"fallback");
  assert.equal(f.runs[3].status,"cancelled");
  assert.equal(f.runs[1].status,"running");
  assert.equal(f.group().phase,"running");
});
it("limits advice to unique worker keys and one short explanation",()=>{
 const {parseAdvice}=require("../dist/orchestration/review");
 const keys=["step1","step2"];
 for(const affected of [["step1","step1"],["__summary"],["unknown"],null]){
   assert.equal(parseAdvice(JSON.stringify({affected,reason:"x"}),keys),undefined);
 }
 assert.deepEqual(parseAdvice('{"affected":[],"reason":"只调整排版"}',keys).affected,[]);
});

it("starts a dependent step only after its inputs finish and hands it their results", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup({ ...plan, client_request_id: "dag", steps: [
    { executor_id: "a", instruction: "找出异常订单" },
    { executor_id: "b", instruction: "核对合同", depends_on: [1] },
  ] });
  await f.poll();
  assert.equal(f.starts.length, 1);
  assert.match(f.starts[0].task, /找出异常订单/);
  assert.equal(f.group().steps[1].state, "queued");
  f.finish(0, "异常订单 A1、A2");
  await f.poll();
  assert.equal(f.starts.length, 2);
  assert.match(f.starts[1].task, /前置步骤结果/);
  assert.match(f.starts[1].task, /异常订单 A1、A2/);
  f.finish(1, "合同一致");
  await f.poll();
  assert.equal(f.starts.length, 3);
  assert.match(f.starts[2].task, /合同一致/);
});

it("blocks dependents of a failed step and lists them as missing in partial delivery", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup({ ...plan, client_request_id: "blocked", steps: [
    { executor_id: "a", instruction: "找出异常订单" },
    { executor_id: "b", instruction: "核对合同", depends_on: [1] },
    { executor_id: "b", instruction: "统计库存" },
  ] });
  await f.poll();
  assert.equal(f.starts.length, 2);
  Object.assign(f.runs[0], { status: "failed" });
  await f.poll();
  assert.equal(f.starts.length, 2);
  assert.equal(f.group().steps[1].state, "blocked");
  f.finish(1, "库存 34");
  await f.poll();
  assert.equal(f.group().phase, "needs_decision");
  f.action("partial");
  await f.poll();
  assert.equal(f.starts.length, 3);
  assert.match(f.starts[2].task, /前置步骤未完成/);
});

it("marks a finished dependent outdated when its input is redone", async (t) => {
  const f = await fixture(t);
  await f.agent.createGroup({ ...plan, client_request_id: "stale", steps: [
    { executor_id: "a", instruction: "找出异常订单" },
    { executor_id: "b", instruction: "核对合同", depends_on: [1] },
  ] });
  await f.poll();
  f.finish(0, "异常订单 A1");
  await f.poll();
  f.finish(1, "合同一致");
  await f.poll();
  assert.equal(f.starts.length, 3);
  f.finish(2, "");
  await f.poll();
  f.advance();
  await f.poll();
  assert.equal(f.group().phase, "needs_decision");
  const g = f.group();
  f.agent.groupAction(g.id, { action: "revise_goal", client_request_id: "redo", expected_version: g.version,
    goal: "报告。重新找异常订单", affected: ["step1"], instructions: { step1: "重新找出异常订单" } });
  await f.poll();
  assert.equal(f.starts.length, 4);
  f.finish(3, "异常订单 A3");
  await f.poll();
  assert.equal(f.group().steps[1].state, "failed");
  assert.equal(f.starts.length, 4);
  f.action("retry", 1);
  await f.poll();
  assert.equal(f.starts.length, 5);
  assert.match(f.starts[4].task, /异常订单 A3/);
});

it("rejects cyclic, unknown and self dependencies", async (t) => {
  const f = await fixture(t);
  for (const steps of [
    [{ executor_id: "a", instruction: "甲", depends_on: [2] }, { executor_id: "b", instruction: "乙", depends_on: [1] }],
    [{ executor_id: "a", instruction: "甲" }, { executor_id: "b", instruction: "乙", depends_on: [3] }],
    [{ executor_id: "a", instruction: "甲" }, { executor_id: "b", instruction: "乙", depends_on: [2] }],
  ]) await assert.rejects(() => f.agent.createGroup({ ...plan, client_request_id: JSON.stringify(steps), steps }), /循环|不存在|自己/);
});

it("persists the concrete source-selected member across group restart", async t => {
  const { DatabaseSync } = require("node:sqlite");
  const f = await fixture(t);
  f.kernel.listExecutors = async () => ["agent-source:dsh", "a", "b"].map(id => ({
    id, label: id, interactive: true, cancel: true,
  }));
  const start = f.kernel.startRun.bind(f.kernel);
  f.kernel.startRun = async request => {
    const run = await start(request);
    if (request.executorId === "agent-source:dsh") Object.assign(run, {
      executor_id: "a", agent_source: "dsh", installation_id: "install-a",
    });
    return run;
  };
  await f.poll();
  await f.agent.createGroup({ ...plan, client_request_id: "source-group", executor_id: "agent-source:dsh",
    steps: [{ executor_id: "agent-source:dsh", instruction: "统计" }, { executor_id: "b", instruction: "核查" }] });
  await flush();
  const first = f.runs.find(run => run.agent_source === "dsh");
  assert.ok(first);
  const db = new DatabaseSync(join(f.dataDir, "agent.db"));
  const before = db.prepare("SELECT actual_executor_id,actual_installation_id FROM group_attempts WHERE executor_id=?").get("agent-source:dsh");
  assert.equal(before.actual_executor_id, "a");
  assert.equal(before.actual_installation_id, "install-a");
  db.close();
  const count = f.starts.length;
  await f.restart();
  await f.poll();
  assert.equal(f.starts.length, count);
  const after = new DatabaseSync(join(f.dataDir, "agent.db"));
  const binding = after.prepare("SELECT actual_executor_id,actual_installation_id FROM group_attempts WHERE executor_id=?").get("agent-source:dsh");
  assert.equal(binding.actual_executor_id, "a");
  assert.equal(binding.actual_installation_id, "install-a");
  first.installation_id = "install-other";
  f.finish(f.runs.indexOf(first), "foreign result");
  await f.poll();
  assert.notEqual(f.group().steps[0].state, "ready");
  first.installation_id = "install-a";
  after.prepare("UPDATE group_attempts SET actual_executor_id=? WHERE executor_id=?").run("wrong-account", "agent-source:dsh");
  after.close();
  f.finish(f.runs.indexOf(first), "do not accept this result");
  await f.poll();
  assert.equal(f.group().steps[0].state, "failed");
});

it("queues same-source starts until admission while both runs can stay active", async t => {
  const f = await fixture(t);
  const source = "agent-source:dsh";
  f.kernel.listExecutors = async () => [source, "a", "b"].map(id => ({
    id, label: id, interactive: true, cancel: true,
  }));
  const start = f.kernel.startRun.bind(f.kernel);
  let release;
  const admission = new Promise(resolve => { release = resolve; });
  let requests = 0;
  f.kernel.startRun = async request => {
    const member = ++requests === 1 ? "a" : "b";
    if (member === "a") await admission;
    return Object.assign(await start(request), {
      executor_id: member, agent_source: "dsh", installation_id: "install-" + member,
    });
  };
  await f.poll();
  await f.agent.createGroup({ ...plan, executor_id: source,
    steps: plan.steps.map(step => ({ ...step, executor_id: source })) });
  await flush();
  assert.equal(requests, 1);
  release();
  await flush();
  assert.equal(requests, 2);
  assert.deepEqual(f.runs.map(run => [run.installation_id, run.status]),
    [["install-a", "running"], ["install-b", "running"]]);
});
