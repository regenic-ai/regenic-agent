const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { createHttpKernel } = require("../dist/kernel");
const { PersonalAgent } = require("../dist/agent");
const repo = process.env.REGENIC_REPO;
const harness = repo ? require(join(repo, "apps/api/test/personal-api-harness.cjs")) : null;

test("assistant source selection keeps a conversation's account after restart", { skip: !harness && "REGENIC_REPO required" }, async () => {
  const root = await harness.createRoot();
  const dataDir = await mkdtemp(join(tmpdir(), "regenic-source-"));
  const a = await harness.startDshWebStub();
  const b = await harness.startDshWebStub();
  const { app, origin } = await harness.startPersonalApi(join(root, "db"), join(root, "blobs"));
  const post = async (path, body) => {
    const response = await fetch(origin + "/v1/me/" + path, { method: "POST", headers: {
      "content-type": "application/json", "x-regenic-personal-key": harness.PERSONAL_API_KEY,
    }, body: JSON.stringify(body) });
    const value = await response.json();
    assert.equal(response.status, 201, JSON.stringify(value));
    return value;
  };
  let agent;
  async function waitFor(check) {
    for (let i = 0; i < 200; i++) {
      if (check()) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("timed out waiting for dispatch");
  }
  try {
    const installations = new Map();
    for (const server of [a, b]) {
      const row = await post("connectors", { connector_type: "dsh-session", config: { transport: "web", base_url: server.origin } });
      const executor = await post("executors", { kind: "local_connector", config: { installation_id: row.id } });
      installations.set(executor.id, row.id);
    }
    const ids = [...installations.keys()];
    await post("agent-pools/build", { members: ids.map(executor_id => ({ executor_id, max_active: 4 })) });
    const kernel = createHttpKernel({ origin, personalKey: harness.PERSONAL_API_KEY });
    agent = new PersonalAgent({ dataDir, kernel });
    await agent.start();
    await agent.switchExecutor("agent-source:dsh");
    await agent.postMessage("hello", "one");
    await waitFor(() => a.prompts.length + b.prompts.length >= 1);
    await waitFor(() => agent.snapshot().sessions.some(item => item.run_id));
    const run = agent.snapshot().sessions.find(item => item.run_id);
    assert.ok(run);
    assert.ok(installations.has(run.executor_id));
    const [selected, other] = run.executor_id === ids[0] ? [a, b] : [b, a];
    const counts = () => [selected.prompts.length, other.prompts.length];
    assert.deepEqual(counts(), [1, 0]);
    await kernel.stopRun(run.run_id);
    await agent.poll();
    agent.close();
    agent = new PersonalAgent({ dataDir, kernel });
    await agent.start();
    await agent.postMessage("next", "two");
    await waitFor(() => a.prompts.length + b.prompts.length >= 2);
    assert.deepEqual(counts(), [2, 0]);
    assert.equal(agent.snapshot().executor_id, "agent-source:dsh");
    const conversation = agent.snapshot().conversations[0].id;
    await agent.createGroup({ conversation_id: conversation, client_request_id: "group-one", executor_id: "agent-source:dsh",
      goal: "Review", steps: [{ executor_id: "agent-source:dsh", instruction: "First" },
        { executor_id: "agent-source:dsh", instruction: "Second" }] });
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    try {
      let rows;
      const bindings = () => db.prepare("SELECT task_id,actual_executor_id,actual_installation_id FROM group_attempts WHERE executor_id=? ORDER BY task_id").all("agent-source:dsh");
      await waitFor(() => {
        rows = bindings();
        return rows.length === 2 && rows.every(row => row.actual_executor_id && row.actual_installation_id);
      });
      assert.deepEqual(new Set(rows.map(row => row.actual_executor_id)), new Set(ids));
      for (const row of rows) {
        assert.equal(row.actual_installation_id, installations.get(row.actual_executor_id));
      }
      await waitFor(() => a.prompts.length + b.prompts.length >= 4);
      assert.deepEqual(counts(), [3, 1]);
      const binding = rows.map(row => ({ ...row }));
      agent.close();
      agent = new PersonalAgent({ dataDir, kernel });
      await agent.start();
      const restored = bindings().map(row => ({ ...row }));
      assert.deepEqual(restored, binding);
      assert.deepEqual(counts(), [3, 1]);
    } finally { db.close(); }
  } finally {
    agent?.close();
    await app.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
