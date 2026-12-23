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
      "this.kernel.stopRun(",
      "this.kernel.tryDailyFlow",
      "this.kernel.ensureDailyFlow",
      "this.kernel.retargetDailyFlow",
    ]) {
      const lines = agent.split("\n").filter((line) => line.includes(call));
      for (const line of lines) {
        assert.equal(line.includes("this.io(") || line.includes("runtime.invoke"), true, line);
      }
    }
  });

  it("does not keep a process-wide daily confirmation slot", () => {
    const agent = source("agent.ts");
    const commands = source("command-service.ts");
    const choices = source("daily-choice.ts");
    assert.equal(agent.includes('meta("daily-choice")'), false);
    assert.equal(commands.includes("dailyChoiceKey"), true);
    assert.equal(choices.includes("daily-choice-id:${choiceId}"), true);
    assert.equal(agent.includes("CommandService"), true);
  });

  it("keeps a claimed try-run operation immutable", () => {
    const dispatcher = source("command-dispatcher.ts");
    const claim = dispatcher.slice(dispatcher.indexOf("export function claimDaily"), dispatcher.indexOf("export function claimSteer"));
    assert.equal(claim.includes('operation: "daily"'), false);
    assert.equal(claim.includes("daily-try"), true);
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
    assert.equal(reconciler.includes("this.host.kernel.ensureDailyFlow"), false);
    assert.equal(reconciler.includes("this.host.kernel.retargetDailyFlow"), false);
    assert.equal(reconciler.includes("this.host.kernel.tryDailyFlow!("), false);
    assert.equal(reconciler.includes("startDispatch("), true);
    assert.equal(reconciler.includes("steerDispatch("), true);
    assert.equal(reconciler.includes("dispatchDaily("), true);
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
    assert.equal(agent.includes("IndependentLoop"), true);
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

  it("migrates leftover try-run identity and isolates incomplete records", () => {
    const store = source("store.ts");
    assert.equal(store.includes("migrateDailyTryIdentity"), true);
    assert.equal(store.includes('waiting_reason: "verify"'), true);
    assert.equal(source("agent.ts").includes("readDailyFlow"), true);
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

  it("observes each run independently and keeps the origin message on a try-run", () => {
    assert.equal(source("agent.ts").includes("observeOneRun"), true);
    assert.equal(source("agent.ts").includes("startObserveRun"), true);
    assert.equal(source("agent.ts").includes("waitForObserves"), true);
    assert.equal(source("kernel.ts").includes("/report-target"), true);
    assert.equal(source("kernel.ts").includes("PATCH"), true);
    assert.equal(source("command-dispatcher.ts").includes("origin_bubble_id"), true);
    assert.equal(source("receipt-reconciler.ts").includes("origin_bubble_id"), true);
  });
});
