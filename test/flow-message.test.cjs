const { it } = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { PersonalAgent } = require("../dist/agent");
const { nextOutbound } = require("../dist/orchestration/flow");

const flush = () => new Promise((resolve) => setImmediate(resolve));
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
  const dataDir = mkdtempSync(join(tmpdir(), "flow-"));
  const runs = [];
  const kernel = {
    async listExecutors() {
      return ["a", "b"].map((id) => ({ id, label: id, interactive: true, cancel: true }));
    },
    async startRun(req) {
      const found = !req.continue && runs.find((run) => run.chain_id === req.chainId);
      if (found) return found;
      const run = { run_id: "r" + runs.length, chain_id: req.chainId, executor_id: req.executorId, status: "running", questions: [] };
      runs.push(run);
      return run;
    },
    async stopRun(id) {
      return Object.assign(await this.getRun(id), { status: "cancelled" });
    },
    async getRun(id) {
      return runs.find((run) => run.run_id === id);
    },
    async listItems() {
      return { items: [], cursor: 0 };
    },
    async listThreadActivities() {
      return { items: [] };
    },
  };
  let agent;
  async function restart() {
    agent?.close();
    agent = new PersonalAgent({ dataDir, kernel, now: () => new Date() });
    await agent.start();
    await flush();
  }
  await restart();
  t.after(() => agent.close());
  return {
    dataDir,
    runs,
    restart,
    get agent() {
      return agent;
    },
    async poll() {
      await flush();
      await agent.poll();
      await flush();
    },
    group() {
      return agent.snapshot().task_groups[0];
    },
    finish(index, text) {
      Object.assign(runs[index], { status: "completed", summary: text, result_kind: text ? "message" : "empty" });
    },
  };
}

function rows(dataDir, sql, ...params) {
  const db = new DatabaseSync(join(dataDir, "agent.db"));
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

it("records a new collaboration in the message log and does not duplicate a replay", async (t) => {
  const f = await fixture(t);
  const id = await f.agent.createGroup(plan);
  await flush();
  f.finish(0, "一");
  f.finish(1, "二");
  await f.poll();
  f.finish(2, "汇总完成");
  await f.poll();
  const group = f.group();
  assert.equal(group.phase, "delivered");
  assert.ok(group.activity.length > 0);
  const messages = rows(f.dataDir, "SELECT kind, dedupe_key, revision, state FROM flow_messages WHERE flow_id=?", id);
  assert.ok(messages.some((row) => row.kind === "result"));
  assert.ok(messages.some((row) => row.kind === "outbound" && row.state === "sent"));
  assert.equal(rows(f.dataDir, "SELECT count(*) AS n FROM group_mail WHERE group_id=?", id)[0].n, 0);
  const before = messages.length;
  await f.restart();
  await f.poll();
  const after = rows(f.dataDir, "SELECT dedupe_key FROM flow_messages WHERE flow_id=?", id);
  assert.equal(after.length, before);
  assert.equal(new Set(after.map((row) => row.dedupe_key)).size, after.length);
  assert.equal(f.group().phase, "delivered");
  assert.equal(f.agent.snapshot().bubbles.filter((bubble) => bubble.id === "group-answer-" + id).length, 1);
});

it("keeps a group created before the message log on the old inbox", async (t) => {
  const f = await fixture(t);
  const id = await f.agent.createGroup(plan);
  await flush();
  const db = new DatabaseSync(join(f.dataDir, "agent.db"));
  db.prepare("DELETE FROM meta WHERE key=?").run("flow_log:" + id);
  db.close();
  f.finish(0, "一");
  f.finish(1, "二");
  await f.poll();
  f.finish(2, "汇总完成");
  await f.poll();
  assert.equal(f.group().phase, "delivered");
  assert.ok(f.group().activity.length > 0);
  assert.ok(rows(f.dataDir, "SELECT count(*) AS n FROM group_mail WHERE group_id=?", id)[0].n > 0);
  assert.equal(rows(f.dataDir, "SELECT count(*) AS n FROM flow_messages WHERE flow_id=?", id)[0].n, 0);
});

it("rejects an outbound transition that skips the receipt", () => {
  assert.equal(nextOutbound("sending", "sent"), "sent");
  assert.equal(nextOutbound("sent", "sent"), "sent");
  assert.throws(() => nextOutbound("draft", "sent"), /不能从 draft 变为 sent/);
  assert.throws(() => nextOutbound("sent", "sending"), /不能从 sent 变为 sending/);
});
