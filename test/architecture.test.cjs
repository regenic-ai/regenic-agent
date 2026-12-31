const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { describe, it } = require("node:test");

const root = join(__dirname, "..", "src");

function source(name) {
  return readFileSync(join(root, name), "utf8");
}

describe("architecture boundaries", () => {
  it("keeps kernel writes off the agent except through the execution runtime", () => {
    const agent = source("agent.ts");
    for (const call of [
      "this.kernel.startRun(",
      "this.kernel.steerRun(",
      "this.kernel.answerRun(",
      "this.kernel.sendReply(",
      "this.kernel.sendAddressMessage(",
      "this.kernel.listAddresses(",
      "this.kernel.getAddressReceipt(",
      "this.kernel.stopRun(",
      "this.kernel.worktreeDiff(",
      "this.kernel.mergeWorktree(",
      "this.kernel.abandonWorktree(",
      "this.kernel.getWorkspace(",
      "this.kernel.putWorkspace(",
      "this.kernel.tryFlow(",
      "this.kernel.updateFlow(",
      "this.kernel.listFlows(",
      "this.kernel.flowActivity(",
    ]) {
      const lines = agent.split("\n").filter((line) => line.includes(call));
      for (const line of lines) {
        assert.equal(line.includes("this.io(") || line.includes("runtime.invoke"), true, line);
      }
    }
  });

  it("listens before recovery so the host health check never waits on start()", () => {
    const main = source("main.ts");
    assert.equal(main.includes("agent.start("), false);
    assert.equal(main.includes(".poll("), false);
    const listen = main.indexOf("await startAgentServer(");
    const begin = main.indexOf("lifecycle.begin(");
    assert.equal(listen >= 0 && begin > listen, true);
    const server = source("server.ts");
    assert.equal(server.includes(".poll("), false);
    assert.equal(server.includes("setInterval("), false);
  });

  it("lets the scheduler resume dispatch while launched work is still running", () => {
    const loop = source("conversation-loop.ts");
    assert.equal(loop.includes("await Promise.all(batch)"), false);
    assert.equal(loop.includes("waitForFollowUp"), true);
    assert.equal(loop.includes("releaseWait"), true);
  });

  it("keeps execution-state writes in the unique committer", () => {
    for (const name of ["agent.ts", "conversation-loop.ts", "receipt-reconciler.ts", "command-dispatcher.ts"]) {
      assert.equal(source(name).includes("commitAttempt("), false, name);
    }
    assert.equal(source("agent.ts").includes("setTurn("), false);
    assert.equal(source("agent.ts").includes("updateCommand("), false);
    assert.equal(source("command-commit.ts").includes("commitAttempt("), true);
  });

  it("replays receipts through the dispatcher instead of calling the kernel from the reconciler", () => {
    const reconciler = source("receipt-reconciler.ts");
    assert.equal(reconciler.includes("this.host.kernel.startRun("), false);
    assert.equal(reconciler.includes("this.host.kernel.steerRun("), false);
    assert.equal(reconciler.includes("startDispatch("), true);
    assert.equal(reconciler.includes("steerDispatch("), true);
  });

  it("binds kernel HTTP calls to the runtime abort signal", () => {
    assert.equal(source("execution-runtime.ts").includes("runWithKernelSignal"), true);
    assert.equal(source("kernel.ts").includes("currentKernelSignal"), true);
  });

  it("runs dispatch, observe, reconcile, and delivery as separate loops", () => {
    const agent = source("agent.ts");
    assert.equal(agent.includes("runDispatchLoop"), true);
    assert.equal(agent.includes("runObserveLoop"), true);
    assert.equal(agent.includes("runReconcileLoop"), true);
    assert.equal(agent.includes("runDeliveryLoop"), true);
    assert.equal(agent.includes("runOrchestrationLoop"), true);
    assert.equal(agent.includes("IndependentLoop"), true);
    assert.equal(agent.includes("this.orchestration.tick("), true);
    assert.equal(source("execution-runtime.ts").includes("DELIVERY_READ_CONCURRENCY"), true);
    assert.equal(agent.includes('lane: RuntimeLane = "read"') || agent.includes('"delivery"'), true);
  });

  it("lets the committer run inside the current gate instead of waiting for itself", () => {
    const agent = source("agent.ts");
    const commit = agent.slice(agent.indexOf("private commitWork"), agent.indexOf("private async enqueue"));
    assert.equal(commit.includes("this.gateContext.getStore()"), true);
    assert.equal(commit.includes("owner === this.currentGate"), true);
    assert.equal(source("receipt-reconciler.ts").includes("releaseWait"), true);
  });

  it("keeps orchestration behind its facade and off the core message flow", () => {
    const { readdirSync } = require("node:fs");
    const modules = readdirSync(join(root, "orchestration")).filter((name) => name.endsWith(".ts"));
    for (const name of modules) {
      const text = source(join("orchestration", name));
      assert.doesNotMatch(text, /from "\.\.\/agent"/, name);
      assert.doesNotMatch(text, /^import \{[^}]*\} from "\.\.\/kernel"/m, name + " may import kernel types only");
      assert.equal(text.includes("insertBubble("), false, name);
      assert.equal(text.includes("updateBubble("), false, name);
      assert.equal(text.includes("this.kernel."), false, name);
      assert.equal(text.includes("store.task("), false, name + " reads tasks through RunReadModel");
      assert.equal(text.includes("store.run("), false, name + " reads runs through RunReadModel");
      assert.equal(text.includes("cardsForRun("), false, name + " reads question cards through RunReadModel");
      assert.doesNotMatch(text, /(FROM|JOIN)\s+(tasks|runs|cards)\b/, name + " queries core execution tables");
      assert.doesNotMatch(text, /(UPDATE|INTO)\s+(tasks|runs|cards)\b/, name + " writes core execution tables");
    }
    for (const name of ["agent.ts", "store.ts", "message-projector.ts", "server.ts", "page.ts"]) {
      const text = source(name);
      assert.doesNotMatch(text, /from "\.\/orchestration\/[^"]+"/, name + " imports orchestration internals");
      assert.doesNotMatch(text, /from "\.\/group-/, name);
      assert.doesNotMatch(text, /(FROM|INTO|UPDATE)\s+(task_groups|group_\w+)/, name + " queries orchestration tables");
      assert.equal(text.includes(".groups."), false, name);
    }
    assert.equal(source("agent.ts").includes("start_task_group"), false);
  });

  it("keeps the message log inside orchestration and writes it in one place", () => {
    const { readdirSync } = require("node:fs");
    for (const name of ["agent.ts", "store.ts", "message-projector.ts", "server.ts", "page.ts"]) {
      assert.equal(source(name).includes("flow_messages"), false, name + " reads the orchestration message log");
    }
    const modules = readdirSync(join(root, "orchestration")).filter((name) => name.endsWith(".ts"));
    for (const name of modules) {
      if (name === "message-log.ts" || name === "store.ts") continue;
      const text = source(join("orchestration", name));
      assert.doesNotMatch(text, /(INSERT INTO|UPDATE)\s+flow_messages\b/, name + " writes the message log directly");
    }
    assert.match(source(join("orchestration", "message-log.ts")), /INSERT INTO flow_messages/);
    assert.match(source(join("orchestration", "flow.ts")), /出站消息不能从/);
  });

  it("lets workers and the coordinator propose outbound messages but not send them", () => {
    const worker = source(join("orchestration", "index.ts"));
    const apply = worker.slice(worker.indexOf("  applyWorker("), worker.indexOf("  answeredCalls("));
    assert.equal(apply.includes("publisher.propose("), true);
    assert.equal(apply.includes("publisher.approve("), false);
    assert.equal(apply.includes("publisher.retry("), false);
    const coordinator = source(join("orchestration", "coordinator.ts"));
    const coordApply = coordinator.slice(coordinator.indexOf("  apply("), coordinator.indexOf("  private gate("));
    assert.equal(coordApply.includes("publisher.propose("), true);
    assert.equal(coordApply.includes("publisher.approve("), false);
    assert.equal(source(join("orchestration", "publisher.ts")).includes("approvedBy !== \"user\""), true);
    assert.equal(source("agent.ts").includes("flow_messages"), false);
  });

  it("sends external addresses only through the core outbox port", () => {
    const { readdirSync } = require("node:fs");
    const modules = readdirSync(join(root, "orchestration")).filter((name) => name.endsWith(".ts"));
    for (const name of modules) {
      const text = source(join("orchestration", name));
      assert.equal(text.includes("sendReply"), false, name);
      assert.equal(text.includes("sendAddressMessage"), false, name);
      assert.equal(text.includes("/v1/me/addresses"), false, name);
      assert.equal(text.includes("/v1/me/replies"), false, name);
    }
    assert.equal(source(join("orchestration", "ports.ts")).includes("OutboxPort"), true);
    assert.equal(source(join("orchestration", "publisher.ts")).includes("this.outbox.send"), true);
    assert.equal(source("agent.ts").includes("flow_messages"), false);
    assert.equal(source(join("orchestration", "publisher.ts")).includes('status: "sent"'), true);
  });

  it("leaves decision gates to the user", () => {
    const { COORDINATOR_TOOL_NAMES } = require("../dist/orchestration/coordinator-tools");
    assert.equal(COORDINATOR_TOOL_NAMES.has("resolve_gate"), false);
    const coordinator = source(join("orchestration", "coordinator.ts"));
    const apply = coordinator.slice(coordinator.indexOf("  apply("), coordinator.indexOf("  private gate("));
    assert.equal(apply.includes("this.resolve("), false);
    assert.equal(coordinator.includes("gates.resolve("), true);
    assert.match(source(join("orchestration", "gates.ts")), /resolver: "user"/);
    assert.match(source(join("orchestration", "gates.ts")), /resolver='user'/);
  });

  it("isolates incomplete records", () => {
    assert.equal(source("store.ts").includes('"isolated"'), true);
  });

  it("selects live item reads from due runs instead of scanning every cursor", () => {
    assert.equal(source("store.ts").includes("openRuns()"), true);
    assert.equal(source("store.ts").includes("runs_observe"), true);
    assert.equal(source("conversation-sync.ts").includes("liveItemCursors"), true);
    assert.equal(source("agent.ts").includes("liveRunsToRead"), true);
    assert.equal(source("agent.ts").includes("liveRunsToSnapshot"), true);
    assert.equal(source("agent.ts").includes("live_item_scan"), true);
    assert.equal(source("agent.ts").includes("status_scan"), true);
  });

  it("observes each run independently", () => {
    assert.equal(source("agent.ts").includes("observeOneRun"), true);
    assert.equal(source("agent.ts").includes("startObserveRun"), true);
    assert.equal(source("agent.ts").includes("waitForObserves"), true);
  });
});
