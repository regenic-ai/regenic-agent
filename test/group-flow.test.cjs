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
      const found = runs.find((r) => r.chain_id === req.chainId);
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
  const id = f.agent.createGroup(plan);
  assert.equal(f.agent.createGroup(plan), id);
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
  f.agent.createGroup(plan);
  await flush();
  f.advance();
  await f.restart();
  assert.equal(f.starts.length, 3);
  assert.deepEqual(f.starts[2], f.starts[0]);
  assert.equal(f.runs.length, 2);
});
it("waits for late output then publishes once in the original chat across restarts", async (t) => {
  const f = await fixture(t);
  f.agent.createGroup(plan);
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
  f.agent.createGroup(plan);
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
  f.agent.createGroup(plan);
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
  f.agent.createGroup(plan);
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
  f.agent.createGroup(plan);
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
  const id = f.agent.createGroup({ ...plan, steps: plan.steps.map((s) => ({ ...s, executor_id: "a" })) });
  await flush();
  assert.equal(f.starts.length, 1);
  assert.throws(() => f.agent.createGroup(plan), /提交编号/);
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
