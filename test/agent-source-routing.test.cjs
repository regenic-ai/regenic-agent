const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHttpKernel } = require("../dist/kernel");
const { adoptExecutor } = require("../dist/conversation-router");
const { groupRelease } = require("../dist/orchestration/release");

test("source selection sends the source while keeping the concrete run identity", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: init.body && JSON.parse(init.body) });
    if (String(url).endsWith("/executors")) return Response.json([
      { executor_type: "a", label: "Account A", capabilities: { interactive: true, continue: true } },
      { executor_type: "b", label: "Account B", capabilities: { interactive: true, continue: true } },
    ]);
    if (String(url).endsWith("/agent-pools")) return Response.json({ pools: [{ source: "dsh", source_target: "agent-source:dsh", members: [{ executor_id: "a" }, { executor_id: "b" }] }] });
    return Response.json({ run_id: "run", chain_id: "chain", executor_id: "a", status: "running" });
  };
  const kernel = createHttpKernel({ origin: "http://localhost", personalKey: "test", fetch });
  const choices = await kernel.listExecutors();
  assert.equal(choices[0].id, "agent-source:dsh");
  assert.equal(choices[0].continue, true);
  assert.equal(groupRelease(choices).allowed.includes("agent-source:dsh"), true);
  const run = await kernel.startRun({ chainId: "chain", executorId: choices[0].id, task: "hello", clientRequestId: "turn-1" });
  assert.equal(run.executor_id, "a");
  assert.equal(calls[2].body.agent_source, "dsh");
  assert.equal(calls[2].body.executor_id, undefined);
  assert.equal(adoptExecutor(choices.filter(c => c.id !== choices[0].id), choices[0].id), null);
});

test("ambiguous pools are not offered and old kernels keep executor choices", async () => {
  let unavailable = false;
  const fetch = async url => {
    if (String(url).endsWith("/executors")) return Response.json([{ executor_type: "a", capabilities: { interactive: true } }]);
    return unavailable ? new Response("not found", { status: 404 }) : Response.json({ pools: [
      { source: "dsh", source_target: "agent-source:dsh" }, { source: "dsh", source_target: "agent-source:dsh" },
    ] });
  };
  const kernel = createHttpKernel({ origin: "http://localhost", personalKey: "test", fetch });
  assert.deepEqual((await kernel.listExecutors()).map(c => c.id), ["a"]);
  unavailable = true;
  assert.deepEqual((await kernel.listExecutors()).map(c => c.id), ["a"]);
});

test("group source result identity requires the original installation", () => {
  const { matchesRunSelection } = require("../dist/run-identity");
  const run = { run_id: "r", chain_id: "c", executor_id: "actual-a", agent_source: "dsh", installation_id: "install-a" };
  assert.equal(matchesRunSelection("agent-source:dsh", run), true);
  assert.equal(matchesRunSelection("agent-source:dsh", { ...run, agent_source: "other" }), false);
  assert.equal(matchesRunSelection("agent-source:dsh", { ...run, installation_id: undefined }), false);
  assert.equal(matchesRunSelection("agent-source:dsh", { ...run, executor_id: "actual-b" }, { executor: "actual-a", installation: "install-a" }), false);
  assert.equal(matchesRunSelection("agent-source:dsh", { ...run, installation_id: "install-b" }, { executor: "actual-a", installation: "install-a" }), false);
  assert.equal(matchesRunSelection("agent-source:dsh", run, { executor: "actual-a", installation: "install-a" }), true);
});

test("front conversation binds actual installation and rejects changed receipts", () => {
  const { CommandCommitter } = require("../dist/command-commit");
  const meta = new Map();
  const current = { attempt_id: "a", version: 1, executor_id: "agent-source:dsh", chain_id: "chain" };
  let committed = 0;
  const store = {
    transaction: f => f(), commandByBubble: () => ({ state: "submitting" }), bubble: () => ({}),
    attempt: () => current, meta: key => meta.get(key), setMeta: (key, value) => meta.set(key, value),
    setTurn() {}, commitAttempt() { committed++; }, updateCommand() {},
  };
  const commit = new CommandCommitter(store, () => new Date());
  const run = { run_id: "r", chain_id: "chain", executor_id: "a", agent_source: "dsh", installation_id: "install-a" };
  assert.equal(commit.acceptStart("bubble", run, current), true);
  assert.equal(commit.acceptStart("bubble", { ...run, run_id: "r2", installation_id: "install-b" }, current), false);
  assert.equal(commit.acceptStart("bubble", { ...run, run_id: "r2", executor_id: "b" }, current), false);
  assert.equal(commit.acceptStart("bubble", { ...run, run_id: "r2", chain_id: "other" }, current), false);
  assert.equal(committed, 1);
  assert.deepEqual(JSON.parse(meta.get("agent-binding:chain")), { target: "agent-source:dsh", executor: "a", installation: "install-a" });
});
