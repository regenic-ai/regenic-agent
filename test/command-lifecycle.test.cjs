const assert = require("node:assert/strict");
const { copyFileSync } = require("node:fs");
const { copyFile, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { DatabaseSync } = require("node:sqlite");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { PersonalAgent } = require("../dist/agent");
const { KernelRequestError } = require("../dist/kernel");

describe("command lifecycle", () => {
  it("T01 recovers the same ordinary start after 409, a later message, and a restart", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    kernel.uncertainNextStart = true;
    await agent.postMessage("普通消息", "t01-plain");
    const first = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t01-plain");
    const requestId = startRequestId(first);
    assert.equal(first.turn_state, "reconciling");
    await agent.postMessage("下一句", "t01-next");
    const recovering = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t01-plain");
    await assert.rejects(() => agent.cancelQueued(recovering.id), /已经不在等待中|已经开始|不能取消/);
    assert.equal(startRequestId(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t01-plain")), requestId);
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    const linked = restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "t01-plain");
    assert.equal(startRequestId(linked), requestId);
    assert.equal(uniqueStarts(kernel, requestId).length, 1);
    assert.equal(kernel.acceptedIds.filter((id) => id === requestId).length, 1);
    kernel.complete(uniqueStarts(kernel, requestId)[0].returned.run_id, "SAY\n普通回答");
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "普通回答").length, 1);
    const next = restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "t01-next");
    assert.notEqual(next.turn_state, "cancelled");
    restarted.close();
  });

  it("T02 refuses local cancel after a lost receipt and replays the original run while offline", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    kernel.loseNextStart = true;
    await agent.postMessage("已经发出", "t02-lost");
    const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t02-lost");
    const requestId = startRequestId(waiting);
    assert.equal(waiting.turn_state, "reconciling");
    await assert.rejects(() => agent.cancelQueued(waiting.id), /已经不在等待中|已经开始|不能取消/);
    kernel.offline.add("inst-a");
    await agent.poll();
    const afterOffline = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t02-lost");
    assert.notEqual(afterOffline.turn_state, "cancelled");
    assert.notEqual(afterOffline.turn_state, "pending");
    await assert.rejects(() => agent.cancelQueued(afterOffline.id), /已经不在等待中|已经开始|不能取消/);
    assert.equal(startRequestId(afterOffline), requestId);
    assert.equal(kernel.acceptedIds.filter((id) => id === requestId).length, 1);
    const linked = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t02-lost");
    assert.equal(linked.turn_state, "running");
    kernel.offline.delete("inst-a");
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(startRequestId(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "t02-lost")), requestId);
    assert.equal(uniqueStarts(kernel, requestId).length, 1);
    kernel.complete(uniqueStarts(kernel, requestId)[0].returned.run_id, "SAY\n补收回来");
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "补收回来").length, 1);
    restarted.close();
  });

  it("T03 lets cancel and claim produce one winner and keeps cancelled text out of later context", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let release;
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    const posted = agent.postMessage("不要带上的正文", "t03-race");
    await waitFor(() => kernel.holdStarted || agent.snapshot().bubbles.some((bubble) => bubble.client_id === "t03-race"));
    const queued = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t03-race");
    const cancel = queued ? agent.cancelQueued(queued.id).then(() => "cancelled", () => "refused") : Promise.resolve("missing");
    release();
    const outcome = await cancel;
    await posted;
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "t03-race");
    const started = kernel.starts.filter((item) => String(item.task).includes("不要带上的正文"));
    if (outcome === "cancelled") {
      assert.equal(bubble.turn_state, "cancelled");
      assert.equal(started.length, 0);
    } else {
      assert.notEqual(bubble.turn_state, "cancelled");
      assert.equal(started.length, 1);
    }
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    await restarted.switchExecutor("inst-b");
    if (outcome === "cancelled") {
      await restarted.postMessage("给 B", "t03-next");
      const next = kernel.starts.at(-1);
      assert.equal(next.executorId, "inst-b");
      assert.equal(String(next.task).includes("不要带上的正文"), false);
      assert.equal(JSON.stringify(next.context ?? null).includes("不要带上的正文"), false);
      const memory = await readMemory(dataDir);
      assert.equal(memory.includes("不要带上的正文"), false);
    } else {
      kernel.complete(started[0].returned.run_id, "SAY\n已开始");
      await restarted.poll();
    }
    restarted.close();
  });

  it("T03 cancel wins when the executor stays offline before any claim", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    kernel.offline.add("inst-a");
    await agent.acceptMessage("离线后取消", "t03-offline");
    await agent.poll();
    const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t03-offline");
    assert.equal(waiting.turn_state, "pending");
    await agent.cancelQueued(waiting.id);
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t03-offline").turn_state, "cancelled");
    kernel.offline.delete("inst-a");
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    await restarted.switchExecutor("inst-b");
    await restarted.postMessage("给 B", "t03-offline-next");
    assert.equal(kernel.starts.some((item) => String(item.task).includes("离线后取消")), false);
    const next = kernel.starts.at(-1);
    assert.equal(String(next.task).includes("离线后取消"), false);
    assert.equal(JSON.stringify(next.context ?? null).includes("离线后取消"), false);
    const memory = await readMemory(dataDir);
    assert.equal(memory.includes("离线后取消"), false);
    restarted.close();
  });

  it("T04 retries a proven rejection once and refuses a changed payload under the same key", async () => {
    const { agent, kernel } = await openAgent();
    kernel.rejectNextStart = new KernelRequestError(409, "executor_unavailable", "原来的执行器暂时不能开始");
    await agent.postMessage("先被拒绝", "t04-reject");
    const rejected = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t04-reject");
    const requestId = startRequestId(rejected) ?? `turn-${rejected.id}`;
    assert.equal(kernel.acceptedIds.length, 0);
    assert.equal(typeof agent.retryQueued, "function");
    await agent.retryQueued(rejected.id);
    await agent.retryQueued(rejected.id);
    assert.equal(kernel.acceptedIds.filter((id) => id === requestId).length, 1);
    assert.equal(uniqueStarts(kernel, requestId).length, 1);
    const saved = uniqueStarts(kernel, requestId)[0];
    await assert.rejects(
      () => kernel.startRun({ ...saved, task: `${saved.task}\n改正文` }),
      (error) => error instanceof KernelRequestError && error.code === "request_conflict",
    );
    assert.equal(kernel.acceptedIds.filter((id) => id === requestId).length, 1);
    kernel.complete(saved.returned.run_id, "SAY\n重试成功");
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body === "重试成功").length, 1);
    agent.close();
  });

  it("backfills commands twice without minting a new request id", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("回填", "backfill-1");
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "backfill-1");
    const requestId = startRequestId(bubble);
    agent.close();
    const { AgentStore } = require("../dist/store");
    const store = new AgentStore(join(dataDir, "agent.db"));
    store.backfillCommands();
    store.backfillCommands();
    const commands = store.commands().filter((item) => item.source_message_id === bubble.id);
    assert.equal(commands.length, 1);
    assert.equal(commands[0].client_request_id, requestId);
    store.close();
    assert.equal(kernel.acceptedIds.filter((id) => id === requestId).length, 1);
  });

  it("T05 steers B once and keeps A's offline actions after refresh", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("B 在跑", "t05-live");
    const liveId = kernel.starts[0].returned.run_id;
    await agent.switchExecutor("inst-a");
    kernel.offline.add("inst-a");
    await agent.acceptMessage("给 A", "t05-a");
    await agent.poll();
    kernel.complete(liveId, "SAY\n收到");
    await agent.poll();
    await agent.postMessage("B 开始", "t05-b");
    await agent.postMessage("B 追加", "t05-more");
    assert.equal(kernel.inputs.filter((item) => item.text === "B 追加").length, 1);
    assert.equal(kernel.inputs.find((item) => item.text === "B 追加").runId, kernel.starts.at(-1).returned.run_id);
    await agent.poll();
    const offline = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05-a");
    assert.equal(offline.turn_state, "pending");
    assert.equal(offline.waiting_reason, "executor_offline");
    assert.deepEqual(offline.allowed_actions, ["wait", "retarget", "cancel"]);
    const queued = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05-more");
    if (queued?.turn_state === "pending") assert.deepEqual(queued.allowed_actions, ["cancel"]);
    agent.close();
  });

  it("T05 lets B start while A is still reconciling an unknown start", async () => {
    const { agent, kernel } = await openAgent();
    kernel.uncertainNextStart = true;
    await agent.postMessage("A 先说", "t05-a-unknown");
    const waiting = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05-a-unknown");
    assert.equal(waiting.turn_state, "reconciling");
    kernel.uncertainRequestIds.add(waiting.client_request_id);
    kernel.stickyUncertain = true;
    await agent.switchExecutor("inst-b");
    await agent.postMessage("B 开始", "t05-b-independent");
    const startedB = kernel.starts.find((item) => item.task.includes("B 开始"));
    assert.equal(Boolean(startedB), true);
    assert.equal(startedB.executorId, "inst-b");
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05-b-independent").turn_state, "running");
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05-a-unknown").turn_state, "reconciling");
    await agent.poll();
    assert.equal(kernel.starts.filter((item) => item.clientRequestId === waiting.client_request_id).length, 1);
    agent.close();
  });

  it("T06 opens a new chain on handover and keeps a queued daily task on the original executor", async () => {
    const { agent, kernel } = await openAgent();
    const flows = [];
    kernel.ensureDailyFlow = async (flow) => {
      flows.push(flow);
      return { outcome: "confirmed", id: "flow-t06", schedule: "每天 09:00" };
    };
    await agent.switchExecutor("inst-b");
    await agent.postMessage("B 先跑", "t06-live");
    const firstChain = kernel.starts[0].chainId;
    const liveId = kernel.starts[0].returned.run_id;
    await agent.switchExecutor("inst-a");
    await agent.acceptMessage("每天 09:00 调研 路由绑定", "t06-daily");
    await agent.poll();
    const queued = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t06-daily");
    assert.equal(queued.target_executor_id, "inst-a");
    await agent.switchExecutor("inst-b");
    kernel.complete(liveId, "SAY\n收到");
    await agent.poll();
    assert.equal(flows.length, 1);
    assert.equal(flows[0].config.handler.executor_type, "inst-a");
    kernel.offline.add("inst-b");
    await agent.poll();
    await agent.postMessage("自动切到 A", "t06-auto");
    const latest = kernel.starts.at(-1);
    assert.equal(latest.executorId, "inst-a");
    assert.notEqual(latest.chainId, firstChain);
    agent.close();
  });

  it("T07 continues yesterday's truncated turn on the original chain while B is running", async () => {
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    const agent = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("看截断", "t07-cut");
    const cut = kernel.starts.at(-1);
    kernel.complete(cut.returned.run_id, "半句");
    kernel.runs.get(cut.returned.run_id).result_kind = "truncated";
    await agent.poll();
    clock = new Date("2026-12-17T07:00:00.000Z");
    await agent.postMessage("第二天", "t07-next");
    const live = kernel.starts.at(-1);
    assert.notEqual(live.chainId, cut.chainId);
    const card = agent.snapshot().cards.find((item) => item.id === `card-${cut.returned.run_id}-continue`);
    await agent.continueTruncated(card.id);
    assert.equal(kernel.inputs.some((item) => String(item.text).includes("继续刚才被截断的回答")), false);
    const continuedNow = kernel.starts.filter((item) => item.continue === true && item.chainId === cut.chainId);
    assert.equal(continuedNow.length, 1);
    assert.equal(continuedNow[0].executorId, "inst-b");
    assert.notEqual(continuedNow[0].returned.run_id, live.returned.run_id);
    agent.close();

    const restarted = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await restarted.start();
    assert.equal(kernel.inputs.some((item) => String(item.text).includes("继续刚才被截断的回答")), false);
    kernel.complete(live.returned.run_id, "SAY\n第二天收到");
    await restarted.poll();
    const continued = kernel.starts.filter((item) => item.continue === true && item.chainId === cut.chainId);
    assert.equal(continued.length, 1);
    assert.equal(continued[0].executorId, "inst-b");
    restarted.close();
  });

  it("T08 recovers a lost steer receipt by input id and does not start another run", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("B 在跑", "t08-live");
    const liveId = kernel.starts[0].returned.run_id;
    kernel.loseNextSteer = true;
    await agent.postMessage("追加一句", "t08-steer");
    const held = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t08-steer");
    assert.equal(held.turn_state, "held");
    assert.deepEqual(held.allowed_actions, ["check"]);
    const requestId = held.client_request_id;
    clock = new Date(clock.getTime() + 60_000);
    await agent.poll();
    await agent.poll();
    assert.equal(kernel.starts.length, 1);
    assert.equal(kernel.inputs.filter((item) => item.clientRequestId === requestId).length, 1);
    const recovered = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t08-steer");
    assert.equal(recovered.turn_state, "done");
    kernel.complete(liveId, "SAY\n收到追加");
    await agent.poll();
    assert.equal(kernel.starts.length, 1);
    agent.close();
  });

  it("T08 keeps a claimed steer on the original input after a crash and two restarts", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("B 在跑", "t08-crash-live");
    const liveId = kernel.starts[0].returned.run_id;
    const snapshot = join(dataDir, "crash-steer.db");
    kernel.afterSteerAccepted = () => snapshotAgentDb(dataDir, snapshot);
    await agent.postMessage("追加一句", "t08-crash-steer");
    const requestId = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t08-crash-steer").client_request_id;
    agent.close();
    kernel.complete(liveId, "SAY\n收到追加");
    await restoreAgentDb(dataDir, snapshot);

    const first = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await first.start();
    await first.poll();
    assert.equal(kernel.starts.length, 1);
    assert.equal(kernel.inputs.filter((item) => item.clientRequestId === requestId).length, 1);
    first.close();

    const second = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await second.start();
    await second.poll();
    assert.equal(kernel.starts.length, 1);
    assert.equal(kernel.inputs.filter((item) => item.clientRequestId === requestId).length, 1);
    assert.equal(second.snapshot().bubbles.filter((bubble) => bubble.body === "收到追加").length, 1);
    second.close();
  });

  it("T08b starts a rejected steer once and never appends that text into the new run", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 在跑", "t08b-live");
    const liveId = kernel.starts[0].returned.run_id;
    kernel.rejectNextSteer = true;
    await agent.postMessage("追加 M", "t08b-steer");
    const rejected = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t08b-steer");
    const steerRequestId = rejected.client_request_id;
    assert.equal(kernel.inputs.filter((item) => item.text === "追加 M").length, 1);
    kernel.complete(liveId, "SAY\nA 结束");
    const beforeStart = join(dataDir, "t08b-before-start.db");
    await snapshotAgentDb(dataDir, beforeStart);
    agent.close();

    await restoreAgentDb(dataDir, beforeStart);
    const afterAccept = join(dataDir, "t08b-after-accept.db");
    kernel.afterStartAccepted = () => snapshotAgentDb(dataDir, afterAccept);
    const lost = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await lost.start();
    lost.close();
    kernel.afterStartAccepted = null;
    const started = kernel.starts.filter((item) => item.task.includes("追加 M"));
    assert.equal(started.length, 1);
    const runB = started[0].returned.run_id;

    await restoreAgentDb(dataDir, afterAccept);
    const recovered = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await recovered.start();
    await recovered.poll();
    assert.equal(kernel.starts.filter((item) => item.task.includes("追加 M")).length, 1);
    assert.equal(kernel.inputs.filter((item) => item.runId === runB && item.text === "追加 M").length, 0);
    const steerBubbleId = recovered.snapshot().bubbles.find((bubble) => bubble.client_id === "t08b-steer").id;
    recovered.close();
    const { AgentStore } = require("../dist/store");
    const store = new AgentStore(join(dataDir, "agent.db"));
    const command = store.commands().find((item) => item.source_message_id === steerBubbleId);
    assert.equal(command.operation === "start" || command.operation === "continue", true);
    assert.equal(command.state, "accepted");
    assert.equal(command.run_id, runB);
    const attempts = store.attemptsFor(command.command_id);
    assert.equal(attempts.some((item) => item.operation === "steer" && item.state === "rejected"), true);
    assert.equal(attempts.filter((item) => (item.operation === "start" || item.operation === "continue") && item.state === "accepted").length, 1);
    store.close();

    await restoreAgentDb(dataDir, beforeStart);
    const before = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await before.start();
    assert.equal(kernel.starts.filter((item) => item.task.includes("追加 M")).length, 1);
    assert.equal(kernel.inputs.filter((item) => item.runId === runB && item.text === "追加 M").length, 0);
    const saved = join(dataDir, "t08b-saved.db");
    await snapshotAgentDb(dataDir, saved);
    before.close();

    for (let i = 0; i < 2; i += 1) {
      await restoreAgentDb(dataDir, saved);
      const restarted = new PersonalAgent({
        dataDir,
        kernel,
        now: () => new Date("2026-12-16T07:00:00.000Z"),
      });
      await restarted.start();
      await restarted.poll();
      assert.equal(kernel.starts.filter((item) => item.task.includes("追加 M")).length, 1);
      assert.equal(kernel.inputs.filter((item) => item.clientRequestId === steerRequestId).length, 1);
      assert.equal(kernel.inputs.filter((item) => item.runId === runB && item.text === "追加 M").length, 0);
      restarted.close();
    }
  });

  it("T05b lets B start while A's input receipt stays unavailable", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 在跑", "t05b-live");
    kernel.loseNextSteer = true;
    await agent.postMessage("A 追加", "t05b-steer");
    const held = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05b-steer");
    assert.equal(held.turn_state, "held");
    kernel.getInputError = new KernelRequestError(503, "unavailable", "回执暂时读不到");
    await agent.switchExecutor("inst-a");
    await agent.postMessage("B 开始", "t05b-b");
    const startedB = kernel.starts.find((item) => item.task.includes("B 开始"));
    assert.equal(Boolean(startedB), true);
    assert.equal(startedB.executorId, "inst-a");
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05b-b").turn_state, "running");
    await agent.poll();
    await agent.poll();
    assert.equal(kernel.starts.filter((item) => item.task.includes("B 开始")).length, 1);
    assert.equal(kernel.inputs.filter((item) => item.text === "A 追加").length, 1);
    kernel.getInputError = null;
    clock = new Date(clock.getTime() + 60_000);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05b-steer").turn_state, "done");
    agent.close();
  });

  it("T05b lets B start while A's input receipt hangs", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 在跑", "t05b-hang-live");
    kernel.loseNextSteer = true;
    await agent.postMessage("A 追加", "t05b-hang-steer");
    let release;
    kernel.hangGetInput = new Promise((resolve) => { release = resolve; });
    await agent.switchExecutor("inst-a");
    const started = agent.postMessage("B 开始", "t05b-hang-b");
    await waitFor(() => kernel.starts.some((item) => item.task.includes("B 开始")));
    assert.equal(kernel.starts.find((item) => item.task.includes("B 开始")).executorId, "inst-a");
    release({ status: "delivered" });
    kernel.hangGetInput = null;
    await started;
    agent.close();
  });

  it("T05c keeps a later input queued until the earlier checking input settles", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("在跑", "t05c-live");
    const liveId = kernel.starts[0].returned.run_id;
    kernel.steerStatus = "checking";
    await agent.postMessage("第二条", "t05c-second");
    const second = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05c-second");
    assert.equal(second.turn_state, "held");
    await agent.postMessage("第三条", "t05c-third");
    assert.equal(kernel.inputs.filter((item) => item.text === "第三条").length, 0);
    assert.notEqual(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05c-third").turn_state, "done");
    await agent.switchExecutor("inst-a");
    await agent.postMessage("另一条链", "t05c-other");
    assert.equal(kernel.starts.some((item) => item.task.includes("另一条链")), true);
    kernel.steerStatus = "delivered";
    kernel.inputs.find((item) => item.text === "第二条").status = "delivered";
    clock = new Date(clock.getTime() + 60_000);
    await agent.poll();
    assert.equal(kernel.inputs.filter((item) => item.text === "第二条").length, 1);
    assert.equal(kernel.inputs.filter((item) => item.text === "第三条").length, 1);
    kernel.complete(liveId, "SAY\n收到");
    await agent.poll();
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await restarted.start();
    assert.equal(kernel.inputs.filter((item) => item.text === "第三条").length, 1);
    restarted.close();
  });

  it("T05c holds a later input after the earlier one is rejected into the next turn", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("在跑", "t05c-reject-live");
    kernel.rejectNextSteer = true;
    await agent.postMessage("第二条", "t05c-reject-second");
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t05c-reject-second").turn_state, "pending");
    await agent.postMessage("第三条", "t05c-reject-third");
    assert.equal(kernel.inputs.filter((item) => item.text === "第三条").length, 0);
    agent.close();
  });

  it("T05c keeps concurrent later input behind an unconfirmed earlier input", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("在跑", "t05c-concurrent-live");
    kernel.steerStatus = "checking";
    await agent.acceptMessages([
      { text: "第二条", clientId: "t05c-concurrent-second" },
      { text: "第三条", clientId: "t05c-concurrent-third" },
    ]);
    await agent.poll();
    assert.equal(kernel.inputs.filter((item) => item.text === "第二条").length, 1);
    assert.equal(kernel.inputs.filter((item) => item.text === "第三条").length, 0);
    agent.close();
  });

  it("backfills attempts twice without minting a new attempt id", async () => {
    const { agent, dataDir } = await openAgent();
    await agent.postMessage("回填尝试", "backfill-attempt");
    agent.close();
    const { AgentStore } = require("../dist/store");
    const store = new AgentStore(join(dataDir, "agent.db"));
    store.backfillAttempts();
    const first = store.attempts().map((item) => item.attempt_id);
    store.backfillAttempts();
    assert.deepEqual(store.attempts().map((item) => item.attempt_id), first);
    assert.equal(first.length, 1);
    store.close();
  });

  it("T09 delivers reverse answers to the matching run and question once", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("两件事", "t09-parent");
    const parent = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t09-parent");
    kernel.complete(kernel.starts[0].returned.run_id, "TASK 报销\n汇总发票\nTASK 订房\n选酒店");
    await agent.poll();
    const invoice = kernel.starts.find((item) => item.task.includes("汇总发票"));
    const room = kernel.starts.find((item) => item.task.includes("选酒店"));
    kernel.runs.get(invoice.returned.run_id).status = "waiting_human";
    kernel.runs.get(invoice.returned.run_id).questions = [{
      question_id: "q-invoice",
      prompt: "确认发票？",
      options: ["确认"],
      items: [{ id: "q", prompt: "确认发票？", options: ["确认"], multi: false, custom: false }],
    }];
    kernel.runs.get(room.returned.run_id).status = "waiting_human";
    kernel.runs.get(room.returned.run_id).questions = [{
      question_id: "q-room",
      prompt: "选房型？",
      options: ["大床"],
      items: [{ id: "q", prompt: "选房型？", options: ["大床"], multi: false, custom: false }],
    }];
    await agent.poll();
    const invoiceCard = agent.snapshot().cards.find((card) => card.question_id === "q-invoice");
    const roomCard = agent.snapshot().cards.find((card) => card.question_id === "q-room");
    await agent.answer(roomCard.id, [{ id: "q", selected: ["大床"] }]);
    await agent.answer(invoiceCard.id, [{ id: "q", selected: ["确认"] }]);
    await agent.answer(roomCard.id, [{ id: "q", selected: ["大床"] }]);
    assert.equal(kernel.answers.length, 2);
    assert.equal(kernel.answers[0].runId, room.returned.run_id);
    assert.equal(kernel.answers[0].input.questionId, "q-room");
    assert.equal(kernel.answers[1].runId, invoice.returned.run_id);
    assert.equal(kernel.answers[1].input.questionId, "q-invoice");
    const { AgentStore } = require("../dist/store");
    const store = new AgentStore(join(dataDir, "agent.db"));
    const tasks = store.tasks();
    assert.equal(tasks.every((task) => task.parent_command_id === `cmd-${parent.id}`), true);
    store.close();
    agent.close();
  });

  it("daily cancel wins before create, and a claimed create cannot be cancelled", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let releaseList;
    kernel.holdListExecutors = new Promise((resolve) => { releaseList = resolve; });
    await agent.acceptMessage("每天 09:00 调研 取消竞态", "daily-race");
    await waitFor(() => kernel.listHeld);
    const queued = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-race");
    assert.equal(Boolean(queued), true);
    const cancelling = agent.cancelQueued(queued.id);
    await waitFor(() => agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-race")?.turn_state === "cancelled");
    releaseList();
    kernel.holdListExecutors = null;
    await cancelling;
    await agent.poll();
    const cancelled = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-race");
    assert.equal(cancelled.turn_state, "cancelled");
    assert.equal(agent.snapshot().bubbles.some((bubble) => String(bubble.body).includes("已设置")), false);
    assert.equal(kernel.dailyCalls, 0);
    const { AgentStore } = require("../dist/store");
    const store = new AgentStore(join(dataDir, "agent.db"));
    assert.equal(store.commandByBubble(cancelled.id).state, "cancelled");
    store.close();
    agent.close();

    const claimed = await openAgent();
    let releaseClaimed;
    claimed.kernel.holdDaily = new Promise((resolve) => { releaseClaimed = resolve; });
    const creating = claimed.agent.postMessage("每天 09:00 调研 提交先赢", "daily-claim");
    await waitFor(() => claimed.kernel.dailyStarted);
    const creatingBubble = claimed.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-claim");
    await assert.rejects(() => claimed.agent.cancelQueued(creatingBubble.id), /已经不在等待中|已经开始|不能取消/);
    releaseClaimed({ outcome: "confirmed", id: "flow-daily", schedule: "每天 09:00" });
    claimed.kernel.holdDaily = null;
    await creating;
    const done = claimed.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-claim");
    assert.equal(done.turn_state, "done");
    assert.equal(claimed.agent.snapshot().bubbles.some((bubble) => String(bubble.body).includes("已设置")), true);
    assert.equal(claimed.kernel.dailyCalls, 1);
    claimed.agent.close();

    const recovered = await openAgent();
    recovered.kernel.loseNextDaily = true;
    await recovered.agent.postMessage("每天 09:00 调研 回执丢失", "daily-lost");
    const lost = recovered.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-lost");
    assert.notEqual(lost.turn_state, "done");
    assert.notEqual(lost.turn_state, "cancelled");
    recovered.agent.close();
    const restarted = new PersonalAgent({
      dataDir: recovered.dataDir,
      kernel: recovered.kernel,
      now: () => new Date("2026-12-16T07:01:00.000Z"),
    });
    await restarted.start();
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-lost").turn_state, "done");
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => String(bubble.body).includes("已设置")).length, 1);
    assert.equal(recovered.kernel.dailyCalls, 2);
    restarted.close();
  });

  it("lets a fifth checking receipt finish while the first four stay checking", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    kernel.extraExecutors = ["inst-c", "inst-d", "inst-e", "inst-f"];
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await agent.start();
    const executors = ["inst-b", "inst-c", "inst-d", "inst-e", "inst-f"];
    kernel.steerStatus = "checking";
    for (const [index, executorId] of executors.entries()) {
      await agent.switchExecutor(executorId);
      await agent.postMessage(`会话 ${index + 1} 在跑`, `fair-live-${index + 1}`);
      await agent.postMessage(`会话 ${index + 1} 追加`, `fair-steer-${index + 1}`);
    }
    const fifth = kernel.inputs.find((item) => item.text === "会话 5 追加");
    assert.equal(Boolean(fifth), true);
    fifth.status = "delivered";
    for (let round = 0; round < 6; round += 1) {
      clock = new Date(clock.getTime() + 60_000);
      await agent.poll();
    }
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "fair-steer-5").turn_state, "done");
    assert.equal(kernel.inputChecks.filter((item) => item.clientRequestId === fifth.clientRequestId).length > 0, true);
    for (let index = 1; index <= 4; index += 1) {
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === `fair-steer-${index}`).turn_state, "held");
    }
    agent.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "fair-steer-5").turn_state, "done");
    restarted.close();
  });

  it("lets B start while A's first start is still hanging", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    let release;
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    kernel.holdStartExecutor = "inst-b";
    const first = agent.acceptMessage("A 先启动", "hang-start-a").then(() => agent.poll());
    await waitFor(() => kernel.holdStarted);
    await agent.acceptMessage("A 同链下一条", "hang-start-a2");
    await agent.switchExecutor("inst-a");
    await agent.acceptMessage("B 随后启动", "hang-start-b");
    const pumping = agent.poll();
    await new Promise((resolve) => setTimeout(resolve, 2300));
    assert.equal(kernel.starts.some((item) => item.task.includes("B 随后启动")), true);
    assert.equal(kernel.starts.filter((item) => item.task.includes("A 同链下一条")).length, 0);
    release();
    kernel.holdStart = null;
    kernel.holdStartExecutor = null;
    await first;
    await pumping;
    assert.equal(kernel.starts.filter((item) => item.task.includes("A 先启动")).length, 1);
    assert.equal(kernel.starts.filter((item) => item.task.includes("B 随后启动")).length, 1);
    agent.close();

    const steered = await openAgent();
    await steered.agent.switchExecutor("inst-b");
    await steered.agent.postMessage("A 在跑", "hang-steer-live");
    let releaseSteer;
    steered.kernel.holdSteer = new Promise((resolve) => { releaseSteer = resolve; });
    const hanging = steered.agent.acceptMessage("A 追加悬挂", "hang-steer-a").then(() => steered.agent.poll());
    await waitFor(() => steered.kernel.holdSteerStarted);
    await steered.agent.acceptMessage("A 同链下一条", "hang-steer-a2");
    await steered.agent.switchExecutor("inst-a");
    await steered.agent.acceptMessage("B 随后启动", "hang-steer-b");
    const steerPump = steered.agent.poll();
    await new Promise((resolve) => setTimeout(resolve, 2300));
    assert.equal(steered.kernel.starts.some((item) => item.task.includes("B 随后启动")), true);
    assert.equal(steered.kernel.inputs.filter((item) => item.text === "A 同链下一条").length, 0);
    releaseSteer();
    steered.kernel.holdSteer = null;
    await hanging;
    await steerPump;
    assert.equal(steered.kernel.inputs.filter((item) => item.text === "A 追加悬挂").length, 1);
    steered.agent.close();
  });

  it("keeps the assistant usable after a hung start returns late", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    let release;
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    kernel.holdStartExecutor = "inst-b";
    const first = agent.acceptMessage("A 先启动", "late-start-a").then(() => agent.poll());
    await waitFor(() => kernel.holdStarted);
    await agent.switchExecutor("inst-a");
    await agent.acceptMessage("B 随后启动", "late-start-b");
    const pumping = agent.poll();
    await new Promise((resolve) => setTimeout(resolve, 2300));
    assert.equal(kernel.starts.some((item) => item.task.includes("B 随后启动")), true);
    await first;
    await pumping;
    release();
    kernel.holdStart = null;
    kernel.holdStartExecutor = null;
    await waitFor(() => kernel.starts.some((item) => item.task.includes("A 先启动")));
    await withDeadline(agent.acceptMessage("C 迟到后继续", "late-start-c"), 1500);
    await withDeadline(agent.switchExecutor("inst-b"), 1500);
    await withDeadline(agent.poll(), 1500);
    assert.equal(kernel.starts.filter((item) => item.task.includes("A 先启动")).length, 1);
    assert.equal(kernel.starts.some((item) => item.task.includes("B 随后启动")), true);
    agent.close();
  });

  it("claims daily recreate and retarget before kernel I/O, and keeps config after a failed try", async () => {
    const created = await openAgent();
    created.kernel.ensureDailyFlow = async (flow, options) => {
      created.kernel.dailyCalls += 1;
      if (!options?.create) return { outcome: "similar", id: "flow-similar", schedule: "每天 09:00" };
      created.kernel.dailyStarted = true;
      if (created.kernel.holdDaily) {
        const held = await created.kernel.holdDaily;
        created.kernel.holdDaily = null;
        return held ?? { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    await created.agent.postMessage("每天 09:00 调研 另建竞态", "daily-similar");
    let releaseCreate;
    created.kernel.holdDaily = new Promise((resolve) => { releaseCreate = resolve; });
    const recreating = created.agent.postMessage("另建一条", "daily-recreate");
    await waitFor(() => created.kernel.dailyStarted);
    const recreateBubble = created.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-recreate");
    const cancelDuringCreate = created.agent.cancelQueued(recreateBubble.id).then(() => "cancelled", (error) => error);
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseCreate({ outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" });
    created.kernel.holdDaily = null;
    const cancelResult = await cancelDuringCreate;
    await recreating;
    assert.notEqual(cancelResult, "cancelled");
    assert.equal(created.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-recreate").turn_state, "done");
    created.agent.close();

    const cancelled = await openAgent();
    cancelled.kernel.ensureDailyFlow = async (_flow, options) => {
      cancelled.kernel.dailyCalls += 1;
      if (!options?.create) return { outcome: "similar", id: "flow-similar", schedule: "每天 09:00" };
      cancelled.kernel.dailyCalls += 1;
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    await cancelled.agent.postMessage("每天 09:00 调研 另建取消", "daily-similar-cancel");
    let releaseList;
    cancelled.kernel.holdListExecutors = new Promise((resolve) => { releaseList = resolve; });
    await cancelled.agent.acceptMessage("另建一条", "daily-recreate-cancel");
    await waitFor(() => cancelled.kernel.listHeld);
    const queued = cancelled.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-recreate-cancel");
    const cancelling = cancelled.agent.cancelQueued(queued.id);
    await waitFor(() => cancelled.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-recreate-cancel")?.turn_state === "cancelled");
    releaseList();
    cancelled.kernel.holdListExecutors = null;
    await cancelling;
    await cancelled.agent.poll();
    assert.equal(cancelled.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-recreate-cancel").turn_state, "cancelled");
    assert.equal(cancelled.agent.snapshot().bubbles.some((bubble) => String(bubble.body).includes("已另建")), false);
    cancelled.agent.close();

    const retargeted = await openAgent();
    retargeted.kernel.ensureDailyFlow = async () => ({ outcome: "similar", id: "flow-similar", schedule: "每天 09:00" });
    retargeted.kernel.retargetDailyFlow = async () => {
      retargeted.kernel.retargetStarted = true;
      if (retargeted.kernel.holdRetarget) {
        await retargeted.kernel.holdRetarget;
        retargeted.kernel.holdRetarget = null;
      }
      return { schedule: "每天 09:00" };
    };
    retargeted.kernel.tryDailyFlow = async () => {
      throw new Error("试跑失败");
    };
    await retargeted.agent.postMessage("每天 09:00 调研 改投竞态", "daily-similar-retarget");
    let releaseRetarget;
    retargeted.kernel.holdRetarget = new Promise((resolve) => { releaseRetarget = resolve; });
    const moving = retargeted.agent.postMessage("改投到这里", "daily-retarget");
    await waitFor(() => retargeted.kernel.retargetStarted);
    const retargetBubble = retargeted.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-retarget");
    const cancelDuringRetarget = retargeted.agent.cancelQueued(retargetBubble.id).then(() => "cancelled", (error) => error);
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseRetarget();
    retargeted.kernel.holdRetarget = null;
    const retargetCancel = await cancelDuringRetarget;
    await moving;
    assert.notEqual(retargetCancel, "cancelled");
    const moved = retargeted.agent.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-retarget");
    assert.equal(moved.turn_state, "done");
    assert.equal(retargeted.agent.snapshot().bubbles.some((bubble) => String(bubble.body).includes("配置已保存")), true);
    assert.equal(retargeted.agent.snapshot().bubbles.some((bubble) => String(bubble.body).includes("没有改动定时调研")), false);
    retargeted.agent.close();
  });

  it("keeps one real in-flight receipt query across timeout and backoff", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("在跑", "inflight-live");
    kernel.loseNextSteer = true;
    await agent.postMessage("追加核对", "inflight-steer");
    let release;
    kernel.hangGetInput = new Promise((resolve) => { release = resolve; });
    clock = new Date(clock.getTime() + 60_000);
    const firstCheck = agent.poll();
    await waitFor(() => kernel.inputChecks.length >= 1);
    await new Promise((resolve) => setTimeout(resolve, 2300));
    clock = new Date(clock.getTime() + 60_000);
    const secondCheck = agent.poll();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(kernel.inputChecks.length, 1);
    release({ status: "delivered" });
    kernel.hangGetInput = null;
    await firstCheck;
    await secondCheck;
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "inflight-steer").turn_state, "done");
    agent.close();
  });

  it("binds a daily confirmation to the original session instead of the latest global choice", async () => {
    const { agent, kernel } = await openAgent();
    const created = [];
    kernel.ensureDailyFlow = async (flow, options) => {
      kernel.dailyCalls += 1;
      if (!options?.create) {
        return { outcome: "similar", id: flow.name.includes("香蕉") ? "flow-banana" : "flow-apple", schedule: "每天 09:00" };
      }
      created.push(flow);
      return { outcome: "confirmed", id: "flow-" + created.length, schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => ({ report_to: null });
    await agent.switchExecutor("inst-a");
    await agent.postMessage("每天 09:00 调研 苹果", "daily-apple");
    const appleCard = agent.snapshot().cards.find((card) => card.type === "question" && card.payload.source === "daily");
    assert.equal(Boolean(appleCard), true);
    assert.equal(appleCard.payload.chain_id.length > 0, true);
    await agent.switchExecutor("inst-b");
    await agent.postMessage("每天 10:00 调研 香蕉", "daily-banana");
    await agent.switchExecutor("inst-a");
    await agent.postMessage("另建一条", "daily-apple-create");
    assert.equal(created.length, 1);
    assert.equal(created[0].config.handler.task.includes("苹果"), true);
    assert.equal(created[0].config.handler.task.includes("香蕉"), false);
    assert.equal(created[0].config.handler.executor_type, "inst-a");
    agent.close();
  });

  it("confirms a retarget whose success receipt was lost after the new address was saved", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投恢复"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投恢复"), "origin-1", "inst-a"),
    };
    let rows = [original];
    let posts = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") return Response.json(rows);
        posts += 1;
        const body = JSON.parse(init.body);
        rows = [{
          ...rows[0],
          config: { ...rows[0].config, report_to: body.report_to },
        }];
        throw new Error("lost retarget receipt");
      },
    });
    await assert.rejects(kernel.retargetDailyFlow("flow-1", flow, original.config.report_to), /lost retarget receipt/);
    assert.equal(posts, 1);
    assert.equal(rows[0].config.report_to.session_id, "dest-1");
    const recovered = await kernel.retargetDailyFlow("flow-1", flow, original.config.report_to);
    assert.equal(recovered.schedule, "每天 09:00");
    assert.equal(recovered.enabled, true);
    assert.equal(posts, 1);
  });

  it("recovers a paused retarget from the saved address and keeps the pause", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投暂停恢复"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      name: "paused",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投暂停恢复"), "origin-1", "inst-a"),
    };
    original.config = { ...original.config, enabled: false };
    let rows = [original];
    let posts = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") return Response.json(rows);
        posts += 1;
        const body = JSON.parse(init.body);
        rows = [{
          ...rows[0],
          name: "paused",
          config: { ...rows[0].config, enabled: false, report_to: body.report_to },
        }];
        throw new Error("lost retarget receipt");
      },
    });
    await assert.rejects(kernel.retargetDailyFlow("flow-1", flow, original.config.report_to), /lost retarget receipt/);
    const recovered = await kernel.retargetDailyFlow("flow-1", flow, original.config.report_to);
    assert.equal(recovered.schedule, "每天 09:00");
    assert.equal(recovered.enabled, false);
    assert.equal(posts, 1);
    assert.equal(rows[0].config.enabled, false);
    assert.equal(rows[0].config.report_to.session_id, "dest-1");
  });

  it("does not recreate a saved daily config when try-run is still pending across restart", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let creates = 0;
    let tries = 0;
    let releaseTry;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) return { outcome: "similar", id: "flow-similar", schedule: "每天 09:00" };
      creates += 1;
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => {
      tries += 1;
      if (tries === 1) await new Promise((resolve) => { releaseTry = resolve; });
      return { report_to: null };
    };
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    await agent.postMessage("每天 09:00 调研 试跑拆分", "daily-try-split");
    const moving = agent.postMessage("另建一条", "daily-try-create");
    await waitFor(() => tries === 1 && creates === 1);
    const snapshot = join(dataDir, "try-pending.db");
    await snapshotAgentDb(dataDir, snapshot);
    releaseTry();
    await moving.catch(() => undefined);
    agent.close();
    await restoreAgentDb(dataDir, snapshot);
    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(creates, 1);
    await restarted.poll();
    assert.equal(creates, 1);
    const recovered = readCommands(dataDir);
    assert.equal(recovered.some((row) => row.operation === "daily-try"), true);
    assert.equal(tries >= 2, true);
    restarted.close();
  });

  it("keeps a claimed try-run as daily-try across restart", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let creates = 0;
    let tries = 0;
    let releaseTry;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) return { outcome: "similar", id: "flow-similar", schedule: "每天 09:00" };
      creates += 1;
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => {
      tries += 1;
      if (tries === 1) await new Promise((resolve) => { releaseTry = resolve; });
      return { report_to: null };
    };
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    await agent.postMessage("每天 09:00 调研 试跑身份", "daily-try-id");
    const moving = agent.postMessage("另建一条", "daily-try-id-create");
    await waitFor(() => tries === 1 && creates === 1);
    const claimed = readCommands(dataDir).find((row) => String(row.source_message_id).startsWith("try:"));
    assert.equal(claimed?.operation, "daily-try");
    const snapshot = join(dataDir, "try-claimed.db");
    await snapshotAgentDb(dataDir, snapshot);
    releaseTry();
    await moving.catch(() => undefined);
    agent.close();
    await restoreAgentDb(dataDir, snapshot);
    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    await restarted.poll();
    assert.equal(creates, 1);
    assert.equal(tries >= 2, true);
    const after = readCommands(dataDir);
    assert.equal(after.find((row) => String(row.source_message_id).startsWith("try:"))?.operation, "daily-try");
    assert.equal(after.find((row) => String(row.source_message_id).startsWith("try:"))?.state, "accepted");
    const origin = restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-try-id-create");
    assert.equal(origin.turn_state, "done");
    const attempts = readAttempts(dataDir);
    const tryAttempt = attempts.find((row) => row.operation === "daily-try");
    const payload = JSON.parse(tryAttempt.payload);
    assert.equal(payload.bubbleId, origin.id);
    assert.equal(payload.origin_bubble_id, origin.id);
    assert.equal(String(payload.bubbleId).startsWith("try:"), false);
    restarted.close();
  });

  it("recovers a try-run after config save crashes before the try command is queued", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let creates = 0;
    let tries = 0;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) return { outcome: "similar", id: "flow-similar", schedule: "每天 09:00" };
      if (creates === 0) creates += 1;
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => {
      tries += 1;
      return { report_to: null };
    };
    const { AgentStore } = require("../dist/store");
    const originalInsert = AgentStore.prototype.insertCommand;
    const snapshot = join(dataDir, "try-outbox.db");
    let captured = false;
    AgentStore.prototype.insertCommand = function insertCommand(row) {
      if (!captured && row.operation === "daily-try") {
        captured = true;
        snapshotAgentDbSync(dataDir, snapshot);
      }
      return originalInsert.call(this, row);
    };
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    try {
      await agent.start();
      await agent.postMessage("每天 09:00 调研 试跑窗口", "daily-try-window");
      await agent.postMessage("另建一条", "daily-try-window-create");
    } finally {
      AgentStore.prototype.insertCommand = originalInsert;
      agent.close();
    }
    assert.equal(captured, true);
    assert.equal(creates, 1);
    await restoreAgentDb(dataDir, snapshot);
    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    await restarted.poll();
    assert.equal(creates, 1);
    assert.equal(tries >= 1, true);
    const origin = restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "daily-try-window-create");
    assert.equal(origin.turn_state, "done");
    restarted.close();
  });

  it("starts another session while a run read is still hanging", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 正在执行", "hang-read-a");
    const runId = kernel.starts.find((item) => item.task.includes("A 正在执行")).returned.run_id;
    let release;
    kernel.holdGetRun = new Promise((resolve) => { release = resolve; });
    kernel.holdGetRunId = runId;
    const observing = agent.poll();
    await waitFor(() => kernel.getRunHeld);
    await agent.switchExecutor("inst-a");
    await agent.acceptMessage("B 随后启动", "hang-read-b");
    const pumping = agent.poll();
    await waitFor(() => kernel.starts.some((item) => item.task.includes("B 随后启动")), 225);
    assert.equal(kernel.starts.some((item) => item.task.includes("B 随后启动")), true);
    release();
    kernel.holdGetRun = null;
    kernel.holdGetRunId = null;
    await observing;
    await pumping;
    agent.close();
  });

  it("shows another session's answer while a run read is still hanging", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 正在执行", "hang-answer-a");
    const runA = kernel.starts.find((item) => item.task.includes("A 正在执行")).returned.run_id;
    await agent.switchExecutor("inst-a");
    await agent.postMessage("B 正在执行", "hang-answer-b");
    const runB = kernel.starts.find((item) => item.task.includes("B 正在执行")).returned.run_id;
    kernel.complete(runB, "SAY\nB 的回答");
    let release;
    kernel.holdGetRun = new Promise((resolve) => { release = resolve; });
    kernel.holdGetRunId = runA;
    const observing = agent.poll();
    await waitFor(() => kernel.getRunHeld);
    await waitFor(() => agent.snapshot().bubbles.some((bubble) => bubble.body === "B 的回答"));
    assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "hang-answer-b")?.turn_state, "done");
    await agent.postMessage("C 新消息", "hang-answer-c");
    assert.equal(kernel.starts.some((item) => item.task.includes("C 新消息")), true);
    release();
    kernel.holdGetRun = null;
    kernel.holdGetRunId = null;
    await observing;
    agent.close();
  });

  it("shows a later answer on another session while a run read stays hung", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 正在执行", "hang-later-a");
    const runA = kernel.starts.find((item) => item.task.includes("A 正在执行")).returned.run_id;
    await agent.switchExecutor("inst-a");
    await agent.postMessage("B 正在执行", "hang-later-b");
    const runB = kernel.starts.find((item) => item.task.includes("B 正在执行")).returned.run_id;
    let release;
    kernel.holdGetRun = new Promise((resolve) => { release = resolve; });
    kernel.holdGetRunId = runA;
    const observing = agent.poll();
    try {
      await waitFor(() => kernel.getRunHeld);
      kernel.complete(runB, "SAY\nB 稍后的回答");
      await agent.poll();
      await waitFor(() => agent.snapshot().bubbles.some((bubble) => bubble.body === "B 稍后的回答"));
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "hang-later-b")?.turn_state, "done");
    } finally {
      release();
      kernel.holdGetRun = null;
      kernel.holdGetRunId = null;
      await observing;
      agent.close();
    }
  });

  it("starts another session while an item read is still hanging", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 正在执行", "hang-list-a");
    let release;
    kernel.holdListItems = new Promise((resolve) => { release = resolve; });
    const observing = agent.poll();
    await waitFor(() => kernel.listItemsHeld);
    await agent.switchExecutor("inst-a");
    await agent.acceptMessage("B 随后启动", "hang-list-b");
    const pumping = agent.poll();
    await waitFor(() => kernel.starts.some((item) => item.task.includes("B 随后启动")), 225);
    assert.equal(kernel.starts.some((item) => item.task.includes("B 随后启动")), true);
    release();
    kernel.holdListItems = null;
    await observing;
    await pumping;
    agent.close();
  });

  it("refuses to overwrite a daily address that another page already changed", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投冲突"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投冲突"), "origin-1", "inst-a"),
    };
    const third = {
      ...original,
      config: {
        ...original.config,
        report_to: { app_id: "regenic.agent", session_id: "third-1", request_id: "third-1" },
      },
    };
    let rows = [third];
    let posts = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") return Response.json(rows);
        posts += 1;
        const body = JSON.parse(init.body);
        rows = [{ id: "flow-1", name: body.name, config: body.config }];
        return Response.json(rows[0]);
      },
    });
    await assert.rejects(
      () => kernel.retargetDailyFlow("flow-1", flow, original.config.report_to),
      /已变化|冲突|改过/,
    );
    assert.equal(posts, 0);
    assert.equal(rows[0].config.report_to.session_id, "third-1");
  });

  it("does not post a retarget after the address changes between the read and the write", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投窗口"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投窗口"), "origin-1", "inst-a"),
    };
    const third = {
      ...original,
      config: {
        ...original.config,
        report_to: { app_id: "regenic.agent", session_id: "third-1", request_id: "third-1" },
      },
    };
    let rows = [original];
    let gets = 0;
    let posts = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") {
          gets += 1;
          const snapshot = rows;
          if (gets === 1) rows = [third];
          return Response.json(snapshot);
        }
        posts += 1;
        const body = JSON.parse(init.body);
        rows = [{ id: "flow-1", name: body.name, config: body.config }];
        return Response.json(rows[0]);
      },
    });
    await assert.rejects(
      () => kernel.retargetDailyFlow("flow-1", flow, original.config.report_to),
      /已变化|冲突|改过/,
    );
    assert.equal(posts, 0);
    assert.equal(rows[0].config.report_to.session_id, "third-1");
  });

  it("asks the core to keep the frozen address when the write itself races", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投条件"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投条件"), "origin-1", "inst-a"),
    };
    const third = {
      ...original,
      config: {
        ...original.config,
        report_to: { app_id: "regenic.agent", session_id: "third-1", request_id: "third-1" },
      },
    };
    let live = original;
    let posts = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") {
          const snapshot = [original];
          live = third;
          return Response.json(snapshot);
        }
        posts += 1;
        const body = JSON.parse(init.body);
        const expected = body.expected_report_to;
        const current = live.config.report_to;
        const next = body.report_to;
        const same = (left, right) => left && right
          && left.app_id === right.app_id
          && left.session_id === right.session_id
          && String(left.request_id ?? "") === String(right.request_id ?? "");
        if (!same(current, expected) && !same(current, next)) {
          return Response.json({ error: { code: "daily_address_conflict", message: "原来的定时任务已被其他操作改过，没有改投" } }, { status: 409 });
        }
        live = { ...live, config: { ...live.config, report_to: next } };
        return Response.json(live);
      },
    });
    await assert.rejects(
      () => kernel.retargetDailyFlow("flow-1", flow, original.config.report_to),
      /已变化|冲突|改过/,
    );
    assert.equal(posts, 1);
    assert.equal(live.config.report_to.session_id, "third-1");
  });

  it("does not overwrite a later address after the confirmed address was empty", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 空地址改投"), "dest-1", "inst-a");
    const cleared = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 空地址改投"), "origin-1", "inst-a"),
    };
    delete cleared.config.report_to;
    const third = {
      ...cleared,
      config: {
        ...cleared.config,
        report_to: { app_id: "regenic.agent", session_id: "third-1", request_id: "third-1" },
      },
    };
    let live = cleared;
    let posts = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") {
          const snapshot = [live];
          live = third;
          return Response.json(snapshot);
        }
        posts += 1;
        const body = JSON.parse(init.body);
        const expected = body.expected_report_to;
        const current = live.config.report_to ?? null;
        const next = body.report_to;
        const same = (left, right) => {
          if (left == null && right == null) return true;
          return left && right
            && left.app_id === right.app_id
            && left.session_id === right.session_id
            && String(left.request_id ?? "") === String(right.request_id ?? "");
        };
        if (!same(current, expected) && !same(current, next)) {
          return Response.json({ error: { code: "daily_address_conflict", message: "原来的定时任务已被其他操作改过，没有改投" } }, { status: 409 });
        }
        live = { ...live, config: { ...live.config, report_to: next } };
        return Response.json(live);
      },
    });
    await assert.rejects(
      () => kernel.retargetDailyFlow("flow-1", flow, null),
      /已变化|冲突|改过/,
    );
    assert.equal(posts, 0);
    assert.equal(live.config.report_to.session_id, "third-1");
  });

  it("retargets from a confirmed empty address when that address is still empty", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 空地址写入"), "dest-1", "inst-a");
    const cleared = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 空地址写入"), "origin-1", "inst-a"),
    };
    delete cleared.config.report_to;
    let live = cleared;
    let expected;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") return Response.json([live]);
        const body = JSON.parse(init.body);
        expected = body.expected_report_to;
        live = { ...live, config: { ...live.config, report_to: body.report_to } };
        return Response.json(live);
      },
    });
    const saved = await kernel.retargetDailyFlow("flow-1", flow, null);
    assert.equal(expected, null);
    assert.equal(saved.schedule, "每天 09:00");
    assert.equal(live.config.report_to.session_id, "dest-1");
  });

  it("refuses retarget when the core has no field-level report-target API", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投旧核"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投旧核"), "origin-1", "inst-a"),
    };
    let posts = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") return Response.json([original]);
        posts += 1;
        return Response.json({ error: { code: "not_found", message: "missing" } }, { status: 404 });
      },
    });
    await assert.rejects(
      () => kernel.retargetDailyFlow("flow-1", flow, original.config.report_to),
      /不支持安全改投/,
    );
    assert.equal(posts, 1);
  });

  it("ends a retarget when the saved task disappears before the write", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投消失"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投消失"), "origin-1", "inst-a"),
    };
    let reads = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") {
          reads += 1;
          return Response.json(reads <= 2 ? [original] : []);
        }
        return Response.json({ error: { code: "not_found", message: "Flow not found" } }, { status: 404 });
      },
    });
    await assert.rejects(
      () => kernel.retargetDailyFlow("flow-1", flow, original.config.report_to),
      /已变化/,
    );
  });

  it("confirms a paused retarget from the saved address and leaves the task paused", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投暂停"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      name: "paused",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投暂停"), "origin-1", "inst-a"),
    };
    original.config = { ...original.config, enabled: false };
    let live = original;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") return Response.json([live]);
        const body = JSON.parse(init.body);
        live = {
          ...live,
          name: "paused",
          config: { ...live.config, enabled: false, report_to: body.report_to },
        };
        return Response.json(live);
      },
    });
    const saved = await kernel.retargetDailyFlow("flow-1", flow, original.config.report_to);
    assert.equal(saved.schedule, "每天 09:00");
    assert.equal(saved.enabled, false);
    assert.equal(live.config.enabled, false);
    assert.equal(live.name, "paused");
    assert.equal(live.config.report_to.session_id, "dest-1");
  });

  it("treats a changed request_id as a different report address", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const flow = dailyFlow(dailyRequest("每天 09:00 调研 改投请求"), "dest-1", "inst-a");
    const original = {
      id: "flow-1",
      ...dailyFlow(dailyRequest("每天 09:00 调研 改投请求"), "origin-1", "inst-a"),
    };
    const changed = {
      ...original,
      config: {
        ...original.config,
        report_to: { ...original.config.report_to, request_id: "other-request" },
      },
    };
    let posts = 0;
    const kernel = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") return Response.json([changed]);
        posts += 1;
        return Response.json(changed);
      },
    });
    await assert.rejects(
      () => kernel.retargetDailyFlow("flow-1", flow, original.config.report_to),
      /已变化|冲突|改过/,
    );
    assert.equal(posts, 0);
  });

  it("holds a retarget after a network interruption without calling it a create", async () => {
    const { agent, kernel } = await openAgent();
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async () => {
      throw new KernelRequestError(502, "unavailable", "连接中断");
    };
    await agent.postMessage("每天 09:00 调研 改投断网", "daily-retarget-offline");
    await agent.postMessage("改投到这里", "daily-retarget-offline-confirm");
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "daily-retarget-offline-confirm");
    assert.equal(bubble.turn_state, "reconciling");
    assert.equal(String(bubble.note ?? "").includes("正在改投"), true);
    assert.equal(String(bubble.note ?? "").includes("正在创建"), false);
    agent.close();
  });

  it("ends an unsupported retarget instead of reconciling it", async () => {
    const { agent, kernel } = await openAgent();
    let retargets = 0;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async () => {
      retargets += 1;
      throw new KernelRequestError(404, "daily_retarget_unsupported", "核心不支持安全改投，没有改投。请升级核心后再试。");
    };
    await agent.postMessage("每天 09:00 调研 改投旧核", "daily-unsupported");
    await agent.postMessage("改投到这里", "daily-unsupported-retarget");
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "daily-unsupported-retarget");
    assert.notEqual(bubble.turn_state, "reconciling");
    assert.equal(String(bubble.note ?? "").includes("正在创建"), false);
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("请升级核心后再试")), true);
    await agent.poll();
    await agent.poll();
    assert.equal(retargets, 1);
    agent.close();
  });

  it("shows that a paused task was retargeted and does not try it", async () => {
    const { agent, kernel } = await openAgent();
    let tries = 0;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async () => ({ schedule: "每天 09:00", enabled: false });
    kernel.tryDailyFlow = async () => {
      tries += 1;
      return { report_to: null };
    };
    await agent.postMessage("每天 09:00 调研 改投暂停展示", "daily-paused");
    await agent.postMessage("改投到这里", "daily-paused-retarget");
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("该任务目前已暂停")), true);
    assert.equal(tries, 0);
    agent.close();
  });

  it("recovers a paused retarget after a lost receipt without trying the task", async () => {
    const { dailyRequest, dailyFlow } = require("../dist/daily");
    const { createHttpKernel } = require("../dist/kernel");
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await agent.start();
    const request = dailyRequest("每天 09:00 调研 改投暂停回执");
    const original = {
      id: "flow-similar",
      name: "paused",
      ...dailyFlow(request, "origin-1", "inst-a"),
    };
    original.config = { ...original.config, enabled: false };
    let live = original;
    let posts = 0;
    let tries = 0;
    const http = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (_url, init = {}) => {
        const method = init.method ?? "GET";
        if (method === "GET") return Response.json([live]);
        posts += 1;
        const body = JSON.parse(init.body);
        live = {
          ...live,
          name: "paused",
          config: { ...live.config, enabled: false, report_to: body.report_to },
        };
        if (posts === 1) throw new Error("lost retarget receipt");
        return Response.json(live);
      },
    });
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = (id, flow, expected) => http.retargetDailyFlow(id, flow, expected);
    kernel.tryDailyFlow = async () => {
      tries += 1;
      return { report_to: null };
    };
    await agent.postMessage("每天 09:00 调研 改投暂停回执", "daily-paused-receipt");
    await agent.postMessage("改投到这里", "daily-paused-receipt-retarget");
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "daily-paused-receipt-retarget");
    assert.equal(bubble.turn_state, "reconciling");
    clock = new Date(clock.getTime() + 60_000);
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("该任务目前已暂停")), true);
    assert.equal(tries, 0);
    assert.equal(posts, 1);
    assert.equal(live.config.enabled, false);
    agent.close();
  });

  it("reopens the daily confirmation after a third-party retarget conflict", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let retargets = 0;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.dailyRows = [{
      id: "flow-similar",
      schedule: "每天 09:00",
      config: { enabled: true, report_to: { app_id: "regenic.agent", session_id: "third-1", request_id: "third-1" } },
    }];
    kernel.retargetDailyFlow = async (_id, flow) => {
      retargets += 1;
      if (retargets === 1) {
        throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
      }
      return { schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async (_id, input) => ({
      run_id: "run-try",
      work_item_id: "work-try",
      report_to: { app_id: "regenic.agent", session_id: input?.command_id ?? "dest", request_id: "dest" },
    });
    await agent.postMessage("每天 09:00 调研 改投再问", "daily-conflict");
    await agent.postMessage("改投到这里", "daily-conflict-retarget");
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "daily-conflict-retarget");
    assert.notEqual(bubble.turn_state, "reconciling");
    assert.equal(String(bubble.note ?? "").includes("正在创建"), false);
    const openCards = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open");
    assert.equal(openCards.length, 1);
    assert.equal(String(openCards[0].payload.prompt).includes("已被其他操作改过"), true);
    assert.equal(String(openCards[0].payload.notice ?? "").includes("重新确认"), false);
    assert.deepEqual(bubble.allowed_actions ?? [], []);
    await assert.rejects(() => agent.retryQueued(bubble.id), /不能重试/);
    kernel.tryDailyFlow = async () => ({ report_to: null });
    await agent.answer(openCards[0].id, [{ id: "choice", selected: ["改投到这里"] }]);
    await agent.poll();
    assert.equal(retargets, 2);
    agent.close();
    const { AgentStore } = require("../dist/store");
    const store = new AgentStore(join(dataDir, "agent.db"));
    const command = store.commandByBubble(bubble.id);
    assert.equal(command.state, "rejected");
    assert.equal(command.waiting_reason, "conflict");
    assert.equal(store.latestAttempt(command.command_id).state, "rejected");
    store.close();
  });

  it("keeps the first daily confirmation card usable after a second card on the same session", async () => {
    const { agent, kernel } = await openAgent();
    const created = [];
    kernel.ensureDailyFlow = async (flow, options) => {
      kernel.dailyCalls += 1;
      if (!options?.create) {
        return {
          outcome: "similar",
          id: flow.name.includes("香蕉") ? "flow-banana" : "flow-apple",
          schedule: flow.name.includes("香蕉") ? "每天 10:00" : "每天 09:00",
        };
      }
      created.push(flow);
      return { outcome: "confirmed", id: "flow-" + created.length, schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => ({ report_to: null });
    await agent.postMessage("每天 09:00 调研 苹果", "daily-apple-card");
    await agent.postMessage("每天 10:00 调研 香蕉", "daily-banana-card");
    const cards = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open");
    assert.equal(cards.length, 2);
    const appleCard = cards.find((card) => String(card.payload.prompt).includes("09:00") || String(card.payload.prompt).includes("苹果"));
    assert.equal(Boolean(appleCard), true);
    await agent.answer(appleCard.id, [{ id: "choice", selected: ["另建一条"] }]);
    await agent.poll();
    assert.equal(created.length, 1);
    assert.equal(created[0].config.handler.task.includes("苹果"), true);
    assert.equal(agent.snapshot().cards.find((card) => card.id === appleCard.id).payload.notice, null);
    const bananaCard = agent.snapshot().cards.find((card) => card.id !== appleCard.id && card.type === "question" && card.payload.source === "daily");
    assert.equal(bananaCard.status, "open");
    await agent.answer(bananaCard.id, [{ id: "choice", selected: ["另建一条"] }]);
    await agent.poll();
    assert.equal(created.length, 2);
    assert.equal(created[1].config.handler.task.includes("香蕉"), true);
    agent.close();
  });

  it("holds a try-run when the remote result is unknown", async () => {
    const { agent, kernel } = await openAgent();
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) return { outcome: "similar", id: "flow-similar", schedule: "每天 09:00" };
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => {
      throw new KernelRequestError(502, "unavailable", "连接中断");
    };
    await agent.postMessage("每天 09:00 调研 试跑未知", "daily-try-unknown");
    await agent.postMessage("另建一条", "daily-try-unknown-create");
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "daily-try-unknown-create");
    assert.equal(bubble.turn_state, "reconciling");
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("这次没有触发成功")), false);
    agent.close();
  });

  it("holds a try-run when the network result is unknown", async () => {
    const { agent, kernel } = await openAgent();
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) return { outcome: "similar", id: "flow-similar", schedule: "每天 09:00" };
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => {
      throw new Error("fetch failed");
    };
    await agent.postMessage("每天 09:00 调研 试跑断网", "daily-try-fetch");
    await agent.postMessage("另建一条", "daily-try-fetch-create");
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "daily-try-fetch-create");
    assert.equal(bubble.turn_state, "reconciling");
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("这次没有触发成功")), false);
    agent.close();
  });

  it("starts another session without waiting for a hung start to time out", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    let release;
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    kernel.holdStartExecutor = "inst-b";
    const first = agent.acceptMessage("A 先启动", "nowait-start-a").then(() => agent.poll());
    await waitFor(() => kernel.holdStarted);
    const switched = Date.now();
    await agent.switchExecutor("inst-a");
    const switchMs = Date.now() - switched;
    const queued = Date.now();
    await agent.acceptMessage("B 随后启动", "nowait-start-b");
    const enqueueMs = Date.now() - queued;
    const pumping = agent.poll();
    await waitFor(() => kernel.starts.some((item) => item.task.includes("B 随后启动")), 40);
    assert.equal(switchMs < 500, true);
    assert.equal(enqueueMs < 500, true);
    assert.equal(kernel.starts.some((item) => item.task.includes("B 随后启动")), true);
    release();
    kernel.holdStart = null;
    kernel.holdStartExecutor = null;
    await first;
    await pumping;
    agent.close();
  });

  it("keeps an interactive start available when receipt queries occupy background slots", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await agent.start();
    await agent.switchExecutor("inst-b");
    const releases = [];
    kernel.extraExecutors = ["inst-c", "inst-d", "inst-e", "inst-f", "inst-g", "inst-h", "inst-i"];
    kernel.hangGetInput = new Promise((resolve) => { releases.push(resolve); });
    const executors = ["inst-b", "inst-c", "inst-d", "inst-e", "inst-f", "inst-g", "inst-h", "inst-i"];
    for (let i = 0; i < executors.length; i += 1) {
      await agent.switchExecutor(executors[i]);
      await agent.postMessage("在跑 " + i, "slot-live-" + i);
      kernel.loseNextSteer = true;
      await agent.postMessage("追加核对 " + i, "slot-steer-" + i);
    }
    clock = new Date(clock.getTime() + 60_000);
    const checking = agent.poll();
    await waitFor(() => kernel.inputChecks.length >= 1);
    await agent.switchExecutor("inst-a");
    const starting = agent.postMessage("正常启动", "slot-start");
    await waitFor(() => kernel.starts.some((item) => item.task.includes("正常启动")), 80);
    assert.equal(kernel.starts.some((item) => item.task.includes("正常启动")), true);
    for (const release of releases) release({ status: "delivered" });
    kernel.hangGetInput = null;
    await checking;
    await starting;
    agent.close();
  });

  it("keeps polling after a recovery retarget conflict", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await agent.start();
    let retargets = 0;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.dailyRows = [{
      id: "flow-similar",
      schedule: "每天 09:00",
      config: { enabled: true, report_to: { app_id: "regenic.agent", session_id: "third-1", request_id: "third-1" } },
    }];
    kernel.retargetDailyFlow = async () => {
      retargets += 1;
      if (retargets === 1) throw new KernelRequestError(502, "unavailable", "连接中断");
      throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
    };
    kernel.tryDailyFlow = async () => ({ report_to: null });
    await agent.postMessage("每天 09:00 调研 恢复冲突", "recover-conflict");
    await agent.postMessage("改投到这里", "recover-conflict-retarget");
    clock = new Date(clock.getTime() + 60_000);
    await agent.poll();
    await agent.acceptMessage("冲突后还能发", "recover-conflict-next");
    await agent.switchExecutor("inst-b");
    await agent.poll();
    const conflicts = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open" && String(card.payload.prompt).includes("已被其他操作改过"));
    assert.equal(conflicts.length, 1);
    assert.equal(agent.snapshot().bubbles.some((bubble) => String(bubble.body).includes("请重新确认")), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.client_id === "recover-conflict-next"), true);
    agent.close();
  });

  it("reconfirms a retarget against the address that is current after a conflict", async () => {
    const { agent, kernel } = await openAgent();
    const current = {
      id: "flow-similar",
      schedule: "每天 09:00",
      config: { report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" } },
    };
    kernel.dailyRows = [current];
    let writes = 0;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return { outcome: "similar", id: current.id, schedule: current.schedule, report_to: current.config.report_to };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async (_id, flow, original) => {
      const live = current.config.report_to;
      const same = (left, right) => left && right && left.session_id === right.session_id;
      if (original && !same(live, original) && !same(live, flow.config.report_to)) {
        throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
      }
      writes += 1;
      current.config.report_to = flow.config.report_to;
      return { schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => ({ report_to: current.config.report_to });
    await agent.postMessage("每天 09:00 调研 改投刷新", "refresh-conflict");
    current.config.report_to = { app_id: "regenic.agent", session_id: "third-1", request_id: "third-1" };
    await agent.postMessage("改投到这里", "refresh-conflict-retarget");
    assert.equal(writes, 0);
    const openCards = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open");
    assert.equal(openCards.length, 1);
    assert.equal(String(openCards[0].payload.prompt).includes("third-1"), false);
    assert.equal(String(openCards[0].payload.prompt).includes("另一段对话"), true);
    assert.equal(String(openCards[0].payload.prompt).includes("Asia/Shanghai") || String(openCards[0].payload.prompt).includes(Intl.DateTimeFormat().resolvedOptions().timeZone), true);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => String(bubble.body).includes("请重新确认")).length, 0);
    await agent.answer(openCards[0].id, [{ id: "choice", selected: ["改投到这里"] }]);
    await agent.poll();
    assert.equal(writes, 1);
    assert.notEqual(current.config.report_to.session_id, "third-1");
    agent.close();
  });

  it("keeps a conflict in reconciliation when the current address cannot be read", async () => {
    const { agent, kernel } = await openAgent();
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async () => {
      throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
    };
    kernel.readDailyFlow = async () => {
      throw new Error("无法读取自动化列表");
    };
    await agent.postMessage("每天 09:00 调研 冲突读失败", "conflict-read-fail");
    await agent.postMessage("改投到这里", "conflict-read-fail-retarget");
    const bubble = agent.snapshot().bubbles.find((item) => item.client_id === "conflict-read-fail-retarget");
    assert.equal(bubble.turn_state, "reconciling");
    assert.equal(agent.snapshot().cards.some((card) => String(card.payload?.prompt ?? "").includes("报告现在发往 origin-1")), false);
    agent.close();
  });

  it("ends a conflict as a changed task when the flow is gone", async () => {
    const { agent, kernel } = await openAgent();
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async () => {
      throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
    };
    kernel.readDailyFlow = async () => null;
    await agent.postMessage("每天 09:00 调研 冲突任务消失", "conflict-missing");
    await agent.postMessage("改投到这里", "conflict-missing-retarget");
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("原来的定时任务已变化")), true);
    assert.equal(agent.snapshot().cards.some((card) => String(card.payload?.prompt ?? "").includes("报告现在发往 origin-1")), false);
    agent.close();
  });

  it("does not present a cleared address as the frozen origin after a conflict", async () => {
    const { agent, kernel } = await openAgent();
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async () => {
      throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
    };
    kernel.readDailyFlow = async () => ({ id: "flow-similar", schedule: "每天 09:00", enabled: true });
    await agent.postMessage("每天 09:00 调研 冲突地址清空", "conflict-cleared");
    await agent.postMessage("改投到这里", "conflict-cleared-retarget");
    const openCards = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open");
    assert.equal(openCards.length, 1);
    assert.equal(String(openCards[0].payload.prompt).includes("origin-1"), false);
    agent.close();
  });

  it("asks before creating another daily task after the saved address was cleared", async () => {
    const { createHttpKernel } = require("../dist/kernel");
    const { agent, kernel } = await openAgent();
    const saved = [];
    const http = createHttpKernel({
      origin: "http://core",
      personalKey: "k",
      fetch: async (url, init = {}) => {
        const method = init.method ?? "GET";
        const path = new URL(url).pathname;
        if (method === "GET") return Response.json(saved);
        if (method === "PATCH") {
          const id = decodeURIComponent(path.split("/").at(-2) ?? "");
          const row = saved.find((item) => item.id === id);
          const body = JSON.parse(init.body);
          row.config = { ...row.config, report_to: body.report_to };
          return Response.json(row);
        }
        const row = { id: `flow-${saved.length + 1}`, ...JSON.parse(init.body) };
        saved.push(row);
        return Response.json(row);
      },
    });
    kernel.ensureDailyFlow = (flow, options) => http.ensureDailyFlow(flow, options);
    kernel.retargetDailyFlow = (id, flow, expected) => http.retargetDailyFlow(id, flow, expected);
    kernel.readDailyFlow = (id) => http.readDailyFlow(id);
    kernel.tryDailyFlow = async () => ({ report_to: saved[0]?.config.report_to ?? null });
    await agent.postMessage("每天 09:00 调研 清空后再发", "cleared-create");
    await agent.poll();
    assert.equal(saved.length, 1);
    delete saved[0].config.report_to;
    await agent.postMessage("每天 09:00 调研 清空后再发", "cleared-again");
    assert.equal(saved.length, 1);
    const openCards = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open");
    assert.equal(openCards.length, 1);
    await agent.answer(openCards[0].id, [{ id: "choice", selected: ["改投到这里"] }]);
    await agent.poll();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].config.report_to.app_id, "regenic.agent");
    assert.equal(Boolean(saved[0].config.report_to.session_id), true);
    agent.close();
  });

  it("submits a confirmed empty address as the retarget compare value", async () => {
    const { agent, kernel } = await openAgent();
    let expected = "unset";
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async (_id, _flow, original) => {
      expected = original;
      if (original !== null) {
        throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
      }
      return { schedule: "每天 09:00", enabled: true };
    };
    kernel.readDailyFlow = async () => ({
      id: "flow-similar",
      schedule: "每天 09:00",
      enabled: true,
      report_to: null,
    });
    kernel.tryDailyFlow = async () => ({ report_to: null });
    await agent.postMessage("每天 09:00 调研 确认空地址", "empty-cas");
    await agent.postMessage("改投到这里", "empty-cas-first");
    const openCards = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open");
    assert.equal(openCards.length, 1);
    await agent.answer(openCards[0].id, [{ id: "choice", selected: ["改投到这里"] }]);
    await agent.poll();
    assert.equal(expected, null);
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("已改投到这里")), true);
    agent.close();
  });

  it("reports pause when a conflict finds the destination already saved", async () => {
    const { agent, kernel } = await openAgent();
    let dest;
    let tries = 0;
    kernel.ensureDailyFlow = async (flow, options) => {
      dest = flow.config.report_to;
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async (_id, flow) => {
      dest = flow.config.report_to;
      throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
    };
    kernel.readDailyFlow = async () => ({
      id: "flow-similar",
      schedule: "每天 09:00",
      enabled: false,
      report_to: dest,
    });
    kernel.tryDailyFlow = async () => {
      tries += 1;
      return { report_to: dest };
    };
    await agent.postMessage("每天 09:00 调研 冲突已到目标暂停", "conflict-paused");
    await agent.postMessage("改投到这里", "conflict-paused-retarget");
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("该任务目前已暂停")), true);
    assert.equal(tries, 0);
    agent.close();
  });

  it("treats a conflict as success when the saved address is the frozen retarget target", async () => {
    const { agent, kernel } = await openAgent();
    let dest;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async (_id, flow) => {
      dest = flow.config.report_to;
      throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
    };
    kernel.readDailyFlow = async () => ({
      id: "flow-similar",
      schedule: "每天 09:00",
      enabled: true,
      report_to: dest,
    });
    kernel.tryDailyFlow = async () => ({ report_to: dest });
    await agent.postMessage("每天 09:00 调研 冲突已到冻结目标", "conflict-frozen");
    await agent.postMessage("改投到这里", "conflict-frozen-retarget");
    await agent.poll();
    assert.equal(agent.snapshot().cards.some((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open"), false);
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("已改投到这里")), true);
    agent.close();
  });

  it("retargets a similar task from another executor without changing that executor", async () => {
    const { agent, kernel } = await openAgent();
    let seen;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: "flow-similar",
          schedule: "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
          executor: "inst-a",
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async (_id, flow) => {
      seen = flow.config.handler.executor_type;
      return { schedule: "每天 09:00", enabled: true };
    };
    kernel.tryDailyFlow = async () => ({ report_to: null });
    await agent.switchExecutor("inst-b");
    await agent.postMessage("每天 09:00 调研 跨执行器改投", "cross-exec");
    await agent.postMessage("改投到这里", "cross-exec-retarget");
    await agent.poll();
    assert.equal(seen, "inst-a");
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("没有改投")), false);
    agent.close();
  });

  it("asks for a card when two confirmations are open and the reply is typed", async () => {
    const { agent, kernel } = await openAgent();
    const retargets = [];
    kernel.ensureDailyFlow = async (flow, options) => {
      if (!options?.create) {
        return {
          outcome: "similar",
          id: flow.name.includes("香蕉") ? "flow-banana" : "flow-apple",
          schedule: flow.name.includes("香蕉") ? "每天 10:00" : "每天 09:00",
          report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" },
        };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async (id) => {
      retargets.push(id);
      return { schedule: "每天 09:00", enabled: true };
    };
    kernel.tryDailyFlow = async () => ({ report_to: null });
    await agent.postMessage("每天 09:00 调研 苹果", "typed-apple");
    await agent.postMessage("每天 10:00 调研 香蕉", "typed-banana");
    await agent.postMessage("改投到这里", "typed-retarget");
    await agent.poll();
    assert.equal(retargets.length, 0);
    assert.equal(agent.snapshot().bubbles.some((item) => String(item.body).includes("请在对应的卡片上选择")), true);
    const openCards = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open");
    assert.equal(openCards.length, 2);
    agent.close();
  });

  it("shows another session's answer while an answer receipt is still hanging", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 提问", "hang-receipt-a");
    const runA = kernel.starts.find((item) => item.task.includes("A 提问")).returned.run_id;
    const run = kernel.runs.get(runA);
    run.status = "waiting_human";
    run.questions = [{
      question_id: "q_aaaaaaaaaaaaaaaaaaaaaaaa",
      prompt: "金额对吗？",
      options: ["对"],
      items: [{ id: "q", prompt: "金额对吗？", options: ["对"] }],
    }];
    await agent.poll();
    const question = agent.snapshot().cards.find((card) => card.question_id);
    kernel.answerStatus = "checking";
    await agent.answer(question.id, [{ id: "q", selected: ["对"] }]);
    let release;
    kernel.holdGetAnswer = new Promise((resolve) => { release = resolve; });
    const observing = agent.poll();
    try {
      await waitFor(() => kernel.getAnswerHeld);
      await agent.switchExecutor("inst-a");
      await agent.postMessage("B 正在执行", "hang-receipt-b");
      const runB = kernel.starts.find((item) => item.task.includes("B 正在执行")).returned.run_id;
      kernel.complete(runB, "SAY\nB 的回答");
      await agent.poll();
      await waitFor(() => agent.snapshot().bubbles.some((bubble) => bubble.body === "B 的回答"));
      assert.equal(agent.snapshot().bubbles.find((bubble) => bubble.client_id === "hang-receipt-b")?.turn_state, "done");
    } finally {
      release();
      kernel.holdGetAnswer = null;
      await observing;
      await agent.poll();
      agent.close();
    }
  });

  it("shows a later sealed answer while another sealed item read stays hung", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 先完成", "hang-sealed-a");
    const runA = kernel.starts.find((item) => item.task.includes("A 先完成")).returned.run_id;
    await agent.switchExecutor("inst-a");
    await agent.postMessage("B 先完成", "hang-sealed-b");
    const runB = kernel.starts.find((item) => item.task.includes("B 先完成")).returned.run_id;
    kernel.complete(runA, "SAY\nA 的回答");
    kernel.complete(runB, "SAY\nB 的回答");
    await agent.poll();
    await waitFor(() => agent.snapshot().bubbles.some((bubble) => bubble.body === "B 的回答"));
    let release;
    kernel.holdListItems = new Promise((resolve) => { release = resolve; });
    kernel.holdListItemsId = runA;
    kernel.pushItem(runA, { seq: 1, kind: "result", body: { summary: "SAY\nA 补回的回答", source: { thread_id: "sess-a" } } });
    const observing = agent.poll();
    try {
      await waitFor(() => kernel.listItemsHeld);
      kernel.pushItem(runB, { seq: 1, kind: "result", body: { summary: "SAY\nB 补回的回答", source: { thread_id: "sess-b" } } });
      await agent.poll();
      await waitFor(() => agent.snapshot().bubbles.some((bubble) => bubble.body === "B 补回的回答"));
    } finally {
      release();
      kernel.holdListItems = null;
      kernel.holdListItemsId = null;
      await observing;
      await agent.poll();
      agent.close();
    }
  });

  it("keeps a missing request_id empty when a conflict refreshes the current address", async () => {
    const { agent, kernel } = await openAgent();
    const current = {
      id: "flow-similar",
      schedule: "每天 09:00",
      config: { report_to: { app_id: "regenic.agent", session_id: "origin-1", request_id: "origin-1" } },
    };
    kernel.dailyRows = [current];
    let writes = 0;
    let lastOriginal;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) {
        return { outcome: "similar", id: current.id, schedule: current.schedule, report_to: current.config.report_to };
      }
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.retargetDailyFlow = async (_id, flow, original) => {
      lastOriginal = original;
      const live = current.config.report_to;
      const same = (left, right) => left && right
        && left.app_id === right.app_id
        && left.session_id === right.session_id
        && String(left.request_id ?? "") === String(right.request_id ?? "");
      if (original && !same(live, original) && !same(live, flow.config.report_to)) {
        throw new KernelRequestError(409, "daily_address_conflict", "原来的定时任务已被其他操作改过，没有改投");
      }
      writes += 1;
      current.config.report_to = flow.config.report_to;
      return { schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => ({ report_to: current.config.report_to });
    await agent.postMessage("每天 09:00 调研 缺编号冲突", "missing-request-conflict");
    current.config.report_to = { app_id: "regenic.agent", session_id: "third-1" };
    await agent.postMessage("改投到这里", "missing-request-conflict-retarget");
    assert.equal(writes, 0);
    const openCards = agent.snapshot().cards.filter((card) => card.type === "question" && card.payload.source === "daily" && card.status === "open");
    assert.equal(openCards.length, 1);
    assert.equal(String(openCards[0].payload.prompt).includes("third-1"), false);
    assert.equal(String(openCards[0].payload.prompt).includes("另一段对话"), true);
    assert.equal(String(openCards[0].payload.prompt).includes("已被其他操作改过"), true);
    await agent.answer(openCards[0].id, [{ id: "choice", selected: ["改投到这里"] }]);
    await agent.poll();
    assert.equal(writes, 1);
    assert.equal(String(lastOriginal?.request_id ?? ""), "");
    assert.equal(lastOriginal?.session_id, "third-1");
    assert.notEqual(current.config.report_to.session_id, "third-1");
    agent.close();
  });

  it("delivers a saved report while a run read is still hanging", async () => {
    const { agent, kernel } = await openAgent();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("A 正在执行", "hang-deliver-a");
    const runId = kernel.starts.find((item) => item.task.includes("A 正在执行")).returned.run_id;
    const origin = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "hang-deliver-a");
    let release;
    kernel.holdGetRun = new Promise((resolve) => { release = resolve; });
    kernel.holdGetRunId = runId;
    const observing = agent.poll();
    await waitFor(() => kernel.getRunHeld);
    kernel.pushDelivery({
      key: "daily/hang",
      schedule_id: "daily",
      run_id: "run-daily",
      destination_id: origin.id,
      request_id: origin.id,
      app_id: "regenic.agent",
      body: "慢读期间的报告",
      disposition: "notify",
    });
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => String(bubble.body).includes("慢读期间的报告")), true);
    await agent.switchExecutor("inst-a");
    await agent.acceptMessage("B 随后启动", "hang-deliver-b");
    await agent.poll();
    assert.equal(kernel.starts.some((item) => item.task.includes("B 随后启动")), true);
    release();
    kernel.holdGetRun = null;
    kernel.holdGetRunId = null;
    await observing;
    agent.close();
  });

  it("migrates a previous try-run claimed as daily and reconciles the original receipt", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let creates = 0;
    let tries = 0;
    kernel.ensureDailyFlow = async (_flow, options) => {
      if (!options?.create) return { outcome: "similar", id: "flow-similar", schedule: "每天 09:00" };
      creates += 1;
      return { outcome: "confirmed", id: "flow-new", schedule: "每天 09:00" };
    };
    kernel.tryDailyFlow = async () => {
      tries += 1;
      return { run_id: "run-try", work_item_id: "work-try", report_to: null };
    };
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    await agent.postMessage("每天 09:00 调研 旧试跑", "legacy-try");
    let releaseTry;
    kernel.tryDailyFlow = async () => {
      tries += 1;
      await new Promise((resolve) => { releaseTry = resolve; });
      return { run_id: "run-try", work_item_id: "work-try", report_to: null };
    };
    const moving = agent.postMessage("另建一条", "legacy-try-create");
    await waitFor(() => tries === 1);
    const snapshot = join(dataDir, "legacy-try.db");
    await snapshotAgentDb(dataDir, snapshot);
    releaseTry();
    await moving.catch(() => undefined);
    agent.close();
    await restoreAgentDb(dataDir, snapshot);
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.exec("UPDATE commands SET operation = 'daily' WHERE source_message_id LIKE 'try:%'");
    db.exec("UPDATE attempts SET operation = 'daily' WHERE operation = 'daily-try'");
    db.close();
    const first = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
    await first.start();
    first.close();
    const second = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
    await second.start();
    await second.poll();
    assert.equal(creates, 1);
    const migrated = readCommands(dataDir).find((row) => String(row.source_message_id).startsWith("try:"));
    assert.equal(migrated?.operation, "daily-try");
    second.close();
  });

  it("counts one checking receipt query as one backoff step", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const kernel = new FakeKernel();
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => clock,
    });
    await agent.start();
    await agent.switchExecutor("inst-b");
    await agent.postMessage("在跑", "backoff-live");
    kernel.steerStatus = "checking";
    await agent.postMessage("追加核对", "backoff-steer");
    const afterSteer = readAttemptCount(dataDir, "steer");
    kernel.getInput = async (runId, clientRequestId) => {
      kernel.inputChecks.push({ runId, clientRequestId });
      return { status: "checking" };
    };
    clock = new Date(clock.getTime() + 60_000);
    await agent.poll();
    const afterCheck = readAttemptCount(dataDir, "steer");
    assert.equal(afterCheck, afterSteer + 1);
    agent.close();
  });
});

function readAttemptCount(dataDir, operation) {
  const db = new DatabaseSync(join(dataDir, "agent.db"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const row = db.prepare("SELECT check_count FROM attempts WHERE operation = ? ORDER BY created_at DESC LIMIT 1").get(operation);
  db.close();
  return row ? row.check_count : 0;
}

async function openAgent() {
  const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
  const kernel = new FakeKernel();
  const agent = new PersonalAgent({
    dataDir,
    kernel,
    now: () => new Date("2026-12-16T07:00:00.000Z"),
  });
  await agent.start();
  return { agent, kernel, dataDir };
}

function snapshotAgentDb(dataDir, dest) {
  const db = new DatabaseSync(join(dataDir, "agent.db"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  return copyFile(join(dataDir, "agent.db"), dest);
}

function snapshotAgentDbSync(dataDir, dest) {
  const db = new DatabaseSync(join(dataDir, "agent.db"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  copyFileSync(join(dataDir, "agent.db"), dest);
}

function readCommands(dataDir) {
  const db = new DatabaseSync(join(dataDir, "agent.db"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const rows = db.prepare("SELECT operation, state, source_message_id FROM commands").all();
  db.close();
  return rows;
}

function readAttempts(dataDir) {
  const db = new DatabaseSync(join(dataDir, "agent.db"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const rows = db.prepare("SELECT operation, state, payload FROM attempts").all();
  db.close();
  return rows;
}

async function restoreAgentDb(dataDir, snapshot) {
  await copyFile(snapshot, join(dataDir, "agent.db"));
  await rm(join(dataDir, "agent.db-wal"), { force: true });
  await rm(join(dataDir, "agent.db-shm"), { force: true });
}

function startRequestId(bubble) {
  if (!bubble) return null;
  if (bubble.client_request_id) return bubble.client_request_id;
  if (!bubble.start_request) return bubble.id ? `turn-${bubble.id}` : null;
  try {
    return JSON.parse(bubble.start_request).clientRequestId ?? null;
  } catch {
    return null;
  }
}

function uniqueStarts(kernel, requestId) {
  const seen = new Map();
  for (const item of kernel.starts) {
    if (item.clientRequestId === requestId && !seen.has(item.clientRequestId)) seen.set(item.clientRequestId, item);
  }
  return [...seen.values()];
}

async function waitFor(check, rounds = 50) {
  for (let i = 0; i < rounds; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}

async function withDeadline(work, ms) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("assistant blocked")), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readMemory(dataDir) {
  const files = ["about.md", "rules.md"];
  const parts = [];
  for (const name of files) {
    try {
      parts.push(await readFile(join(dataDir, name), "utf8"));
    } catch {
      parts.push("");
    }
  }
  return parts.join("\n");
}

class FakeKernel {
  constructor() {
    this.starts = [];
    this.acceptedIds = [];
    this.answers = [];
    this.runs = new Map();
    this.sequence = 0;
    this.offline = new Set();
    this.inputs = [];
    this.inputChecks = [];
    this.uncertainRequestIds = new Set();
    this.dailyCalls = 0;
    this.extraExecutors = [];
    this.statusMoves = new Set();
  }

  async listExecutors() {
    if (this.holdListExecutors) {
      this.listHeld = true;
      await this.holdListExecutors;
      this.holdListExecutors = null;
      this.listHeld = false;
    }
    return [
      { id: "inst-a", label: "DSH", interactive: true, steer: false, continue: false, cancel: false, prompts: true },
      { id: "inst-b", label: "Cursor", interactive: true, steer: true, continue: true, cancel: true, prompts: true },
      ...this.extraExecutors.map((id) => (
        { id, label: id, interactive: true, steer: true, continue: true, cancel: true, prompts: true }
      )),
    ].filter((item) => !this.offline.has(item.id));
  }

  async startRun(input) {
    if (this.holdStart && (!this.holdStartExecutor || this.holdStartExecutor === input.executorId)) {
      this.holdStarted = true;
      await this.holdStart;
      this.holdStart = null;
    }
    const prior = this.starts.find((item) => item.clientRequestId === input.clientRequestId);
    if (prior) {
      if (prior.task !== input.task || prior.chainId !== input.chainId || prior.executorId !== input.executorId
        || JSON.stringify(prior.context ?? null) !== JSON.stringify(input.context ?? null)) {
        throw new KernelRequestError(409, "request_conflict", "conflict");
      }
      if (this.stickyUncertain && this.uncertainRequestIds.has(input.clientRequestId)) {
        throw new KernelRequestError(409, "execution_start_uncertain", "启动结果还不能确认");
      }
      return prior.returned;
    }
    if (this.rejectNextStart) {
      const rejected = this.rejectNextStart;
      this.rejectNextStart = null;
      throw rejected;
    }
    if (this.offline.has(input.executorId)) {
      throw new KernelRequestError(409, "executor_unavailable", "原来的执行器暂时不能开始");
    }
    const run = {
      run_id: `run-${++this.sequence}`,
      chain_id: input.chainId,
      executor_id: input.executorId,
      status: "running",
      questions: [],
    };
    this.runs.set(run.run_id, run);
    this.starts.push({ ...input, returned: run });
    this.acceptedIds.push(input.clientRequestId);
    if (this.afterStartAccepted) await this.afterStartAccepted();
    if (this.loseNextStart) {
      this.loseNextStart = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
    if (this.uncertainNextStart) {
      this.uncertainNextStart = false;
      this.uncertainRequestIds.add(input.clientRequestId);
      throw new KernelRequestError(409, "execution_start_uncertain", "启动结果还不能确认");
    }
    return run;
  }

  async listItems(runId, after = 0) {
    if (this.holdListItems && (!this.holdListItemsId || this.holdListItemsId === runId)) {
      this.listItemsHeld = true;
      await this.holdListItems;
    }
    const items = (this.itemLog?.get(runId) ?? []).filter((item) => item.seq > after);
    const cursor = items.length > 0 ? items[items.length - 1].seq : after;
    return { items, cursor };
  }

  pushItem(runId, item) {
    this.itemLog = this.itemLog ?? new Map();
    const items = this.itemLog.get(runId) ?? [];
    items.push(item);
    this.itemLog.set(runId, items);
  }

  async itemMoves(cursors) {
    return (cursors ?? []).flatMap((cursor) => {
      const items = this.itemLog?.get(cursor.runId) ?? [];
      return items.some((item) => item.seq > cursor.after) ? [cursor.runId] : [];
    });
  }

  async runMoves() {
    const ids = [...(this.statusMoves ?? [])];
    this.statusMoves = new Set();
    return ids;
  }

  async getRun(runId) {
    if (this.holdGetRun && (!this.holdGetRunId || this.holdGetRunId === runId)) {
      this.getRunHeld = true;
      await this.holdGetRun;
    }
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
    const run = await this.getRun(runId);
    run.status = "cancelled";
    return run;
  }

  async steerRun(runId, input) {
    if (this.holdSteer) {
      this.holdSteerStarted = true;
      await this.holdSteer;
      this.holdSteer = null;
    }
    const prior = this.inputs.find((item) => item.runId === runId && item.clientRequestId === input.clientRequestId);
    if (prior) return { status: prior.status ?? "delivered" };
    if (this.rejectNextSteer) {
      this.rejectNextSteer = false;
      this.inputs.push({ runId, ...input, status: "rejected" });
      return { status: "rejected" };
    }
    const status = this.steerStatus ?? "delivered";
    const receipt = { runId, ...input, status };
    this.inputs.push(receipt);
    if (this.afterSteerAccepted) await this.afterSteerAccepted();
    if (this.loseNextSteer) {
      this.loseNextSteer = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
    return { status };
  }

  async getInput(runId, clientRequestId) {
    this.inputChecks.push({ runId, clientRequestId });
    if (this.hangGetInput) return this.hangGetInput;
    if (this.getInputError) throw this.getInputError;
    const found = this.inputs.find((item) => item.runId === runId && item.clientRequestId === clientRequestId);
    return found ? { status: found.status ?? "delivered" } : null;
  }

  ensureDailyFlow = async (flow, options) => {
    this.dailyStarted = true;
    if (this.holdDaily) {
      const held = await this.holdDaily;
      this.holdDaily = null;
      this.dailyCalls += 1;
      return held ?? { outcome: "confirmed", id: "flow-daily", schedule: "每天 09:00" };
    }
    this.dailyCalls += 1;
    if (this.loseNextDaily) {
      this.loseNextDaily = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
    return { outcome: "confirmed", id: "flow-daily", schedule: "每天 09:00" };
  };

  async answerRun(runId, input) {
    this.answers = this.answers ?? [];
    this.answers.push({ runId, input });
    return { status: this.answerStatus ?? "accepted" };
  }

  async getAnswer() {
    if (this.holdGetAnswer) {
      this.getAnswerHeld = true;
      await this.holdGetAnswer;
    }
    return null;
  }

  async sendReply() {
    return { accepted: true };
  }

  async listRecentThreads() {
    return [];
  }

  async listThreadActivities() {
    return { facts: [], messages: [], cursor: null };
  }

  async listScheduleDeliveries(after) {
    this.deliveryReads = (this.deliveryReads ?? 0) + 1;
    const seq = Number(after ?? "0");
    const page = (this.deliveryLog ?? []).filter((item) => item.seq > seq);
    const cursor = page.length > 0 ? String(page[page.length - 1].seq) : (after ?? "0");
    return { cursor, deliveries: page };
  }

  pushDelivery(delivery) {
    this.deliveryLog = this.deliveryLog ?? [];
    this.deliveryLog.push({ seq: this.deliveryLog.length + 1, ...delivery });
  }

  async readDailyFlow(id) {
    const row = (this.dailyRows ?? []).find((item) => item.id === id);
    if (!row) return null;
    return {
      id,
      schedule: row.schedule,
      enabled: row.config.enabled !== false,
      executor: row.config.handler?.executor_type,
      report_to: row.config.report_to ?? null,
    };
  }

  complete(runId, summary) {
    const run = this.runs.get(runId);
    run.status = "completed";
    run.summary = summary;
    run.questions = [];
    (this.statusMoves ??= new Set()).add(runId);
  }
}

describe("command lifecycle replay", () => {
  it("replays 20 seeds of 50 steps against an independent model", async () => {
    for (let seed = 1; seed <= 20; seed += 1) {
      await runReplay(seed, 50);
    }
  });

  it("replays rejected steer, isolated receipt failure, and same-chain order", async () => {
    const rejected = await openAgent();
    await rejected.agent.switchExecutor("inst-b");
    await rejected.agent.postMessage("A 在跑", "replay-t08b-live");
    rejected.kernel.rejectNextSteer = true;
    await rejected.agent.postMessage("追加 M", "replay-t08b-steer");
    rejected.kernel.complete(rejected.kernel.starts[0].returned.run_id, "SAY\nA 结束");
    const beforeStart = join(rejected.dataDir, "replay-t08b.db");
    await snapshotAgentDb(rejected.dataDir, beforeStart);
    rejected.agent.close();
    await restoreAgentDb(rejected.dataDir, beforeStart);
    const restarted = new PersonalAgent({
      dataDir: rejected.dataDir,
      kernel: rejected.kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    const runB = rejected.kernel.starts.find((item) => item.task.includes("追加 M")).returned.run_id;
    assert.equal(rejected.kernel.starts.filter((item) => item.task.includes("追加 M")).length, 1);
    assert.equal(rejected.kernel.inputs.filter((item) => item.runId === runB && item.text === "追加 M").length, 0);
    restarted.close();

    const isolated = await openAgent();
    await isolated.agent.switchExecutor("inst-b");
    await isolated.agent.postMessage("A 在跑", "replay-t05b-live");
    isolated.kernel.loseNextSteer = true;
    await isolated.agent.postMessage("A 追加", "replay-t05b-steer");
    isolated.kernel.getInputError = new KernelRequestError(503, "unavailable", "回执暂时读不到");
    await isolated.agent.switchExecutor("inst-a");
    await isolated.agent.postMessage("B 开始", "replay-t05b-b");
    assert.equal(isolated.kernel.starts.some((item) => item.task.includes("B 开始")), true);
    isolated.agent.close();

    const orderedDir = await mkdtemp(join(tmpdir(), "regenic-agent-cmd-"));
    const orderedKernel = new FakeKernel();
    let orderedClock = new Date("2026-12-16T07:00:00.000Z");
    const orderedAgent = new PersonalAgent({
      dataDir: orderedDir,
      kernel: orderedKernel,
      now: () => orderedClock,
    });
    await orderedAgent.start();
    await orderedAgent.switchExecutor("inst-b");
    await orderedAgent.postMessage("在跑", "replay-t05c-live");
    orderedKernel.steerStatus = "checking";
    await orderedAgent.postMessage("第二条", "replay-t05c-second");
    await orderedAgent.postMessage("第三条", "replay-t05c-third");
    assert.equal(orderedKernel.inputs.filter((item) => item.text === "第三条").length, 0);
    orderedKernel.steerStatus = "delivered";
    orderedKernel.inputs.find((item) => item.text === "第二条").status = "delivered";
    orderedClock = new Date(orderedClock.getTime() + 60_000);
    await orderedAgent.poll();
    assert.equal(orderedKernel.inputs.filter((item) => item.text === "第三条").length, 1);
    orderedAgent.close();
  });
});

async function runReplay(seed, steps) {
  const rng = mulberry32(seed);
  const trace = [];
  const kernel = new ReplayKernel();
  const clock = { ms: Date.parse("2026-12-16T07:00:00.000Z") };
  const dataDir = await mkdtemp(join(tmpdir(), `regenic-agent-replay-${seed}-`));
  const ids = { n: 0 };
  const createId = () => `r${seed}-${++ids.n}`;
  const model = new CommandReplayModel();
  let agent = await openReplayAgent({ dataDir, kernel, clock, createId });
  model.boot();
  try {
    const ops = buildReplayOps(rng, steps);
    for (const op of ops) {
      trace.push(op);
      clock.ms += 1_000;
      await applyReplayOp({ agentRef: () => agent, setAgent: (next) => { agent = next; }, kernel, dataDir, clock, createId, model, op });
      compareReplay({ agent, kernel, dataDir, model, seed, trace });
    }
    await drainReplay({ agent, kernel, model });
    compareReplay({ agent, kernel, dataDir, model, seed, trace });
    const kept = model.commands.filter((row) => row.state !== "cancelled" && row.state !== "rejected").map((row) => row.text);
    const clean = await faultFreeProjection(seed, kept, ops.filter((op) => op.type === "switch"));
    const drained = visibleAnswers(agent);
    assert.equal(drained.length, kept.length + drained.filter((body) => body.startsWith("迟到")).length, `seed ${seed} drained answer count`);
    assert.equal(clean.length, kept.length, `seed ${seed} fault-free answer count`);
    assert.equal(new Set(drained.filter((body) => body.startsWith("答"))).size, kept.length);
    agent.close();
  } catch (error) {
    const report = { seed, trace, error: error instanceof Error ? error.stack : String(error) };
    await writeFile(join(tmpdir(), `command-replay-fail-${seed}.json`), JSON.stringify(report, null, 2));
    try { agent.close(); } catch {}
    throw error;
  }
}

function buildReplayOps(rng, steps) {
  const cover = [
    { type: "enqueue", text: "封面一" },
    { type: "lose" },
    { type: "enqueue", text: "封面二" },
    { type: "restart" },
    { type: "complete" },
    { type: "switch", executor: "inst-b" },
    { type: "enqueue", text: "封面三" },
    { type: "offline", executor: "inst-a" },
    { type: "cancel" },
    { type: "online", executor: "inst-a" },
    { type: "late" },
    { type: "replay" },
  ];
  const ops = cover.slice(0, Math.min(cover.length, steps));
  while (ops.length < steps) ops.push(randomReplayOp(rng, ops.length));
  return ops;
}

function randomReplayOp(rng, index) {
  const roll = rng();
  if (roll < 0.22) return { type: "enqueue", text: `消息${index}` };
  if (roll < 0.32) return { type: "lose" };
  if (roll < 0.42) return { type: "switch", executor: rng() < 0.5 ? "inst-a" : "inst-b" };
  if (roll < 0.50) return { type: "offline", executor: rng() < 0.5 ? "inst-a" : "inst-b" };
  if (roll < 0.58) return { type: "online", executor: rng() < 0.5 ? "inst-a" : "inst-b" };
  if (roll < 0.68) return { type: "cancel" };
  if (roll < 0.76) return { type: "restart" };
  if (roll < 0.86) return { type: "complete" };
  if (roll < 0.93) return { type: "late" };
  return { type: "replay" };
}

async function applyReplayOp(ctx) {
  const { kernel, dataDir, clock, createId, model, op } = ctx;
  let agent = ctx.agentRef();
  if (op.type === "enqueue") {
    model.enqueue(op.text, `c-${model.commands.length + 1}`);
    await agent.postMessage(op.text, model.commands.at(-1).clientId);
    model.settle(kernel);
    return;
  }
  if (op.type === "lose") {
    kernel.loseNextStart = true;
    model.loseNext = true;
    return;
  }
  if (op.type === "switch") {
    if (!kernel.offline.has(op.executor)) {
      model.switchTo(op.executor);
      await agent.switchExecutor(op.executor);
    }
    await agent.poll();
    model.settle(kernel);
    return;
  }
  if (op.type === "offline") {
    kernel.offline.add(op.executor);
    model.offline.add(op.executor);
    await agent.poll();
    model.settle(kernel);
    return;
  }
  if (op.type === "online") {
    kernel.offline.delete(op.executor);
    model.offline.delete(op.executor);
    await agent.poll();
    model.settle(kernel);
    return;
  }
  if (op.type === "cancel") {
    const target = [...model.commands].reverse().find((row) => row.state === "queued");
    model.cancel(target?.clientId ?? null);
    const snap = agent.snapshot().bubbles.find((bubble) => bubble.client_id === target?.clientId);
    if (snap) {
      try { await agent.cancelQueued(snap.id); } catch {}
    }
    await agent.poll();
    model.settle(kernel);
    return;
  }
  if (op.type === "restart") {
    agent.close();
    model.restart();
    agent = await openReplayAgent({ dataDir, kernel, clock, createId });
    ctx.setAgent(agent);
    model.settle(kernel);
    return;
  }
  if (op.type === "complete") {
    const run = [...kernel.runs.values()].find((row) => row.status === "running");
    if (run) {
      const answer = `答${run.run_id}`;
      kernel.complete(run.run_id, `SAY\n${answer}`);
      model.complete(run.run_id, answer);
    }
    await agent.poll();
    model.settle(kernel);
    return;
  }
  if (op.type === "late") {
    const run = [...kernel.runs.values()].find((row) => row.status === "completed");
    if (run && !run.late) {
      run.late = true;
      const answer = `迟到${run.run_id}`;
      kernel.pushItem(run.run_id, {
        seq: (kernel.itemLog.get(run.run_id) ?? []).length + 1,
        kind: "result",
        body: { summary: `SAY\n${answer}`, revision: 2 },
      });
      model.late(run.run_id, answer);
    }
    await agent.poll();
    model.settle(kernel);
    return;
  }
  await agent.poll();
  model.settle(kernel);
}

async function drainReplay({ agent, kernel, model }) {
  kernel.offline.clear();
  model.offline.clear();
  kernel.loseNextStart = false;
  model.loseNext = false;
  for (let i = 0; i < 20; i += 1) {
    for (const run of kernel.runs.values()) {
      if (run.status === "running") {
        const answer = `答${run.run_id}`;
        kernel.complete(run.run_id, `SAY\n${answer}`);
        model.complete(run.run_id, answer);
      }
    }
    await agent.poll();
    model.settle(kernel);
    const open = model.commands.some((row) => row.state === "queued" || row.state === "submitting" || row.state === "reconciling");
    const running = [...kernel.runs.values()].some((row) => row.status === "running");
    if (!open && !running) break;
  }
}

async function faultFreeProjection(seed, texts, switches) {
  const kernel = new ReplayKernel();
  const clock = { ms: Date.parse("2026-12-16T07:00:00.000Z") };
  const dataDir = await mkdtemp(join(tmpdir(), `regenic-agent-clean-${seed}-`));
  const ids = { n: 0 };
  const createId = () => `c${seed}-${++ids.n}`;
  const agent = await openReplayAgent({ dataDir, kernel, clock, createId });
  try {
    let switchAt = 0;
    for (let i = 0; i < texts.length; i += 1) {
      clock.ms += 1_000;
      if (switchAt < switches.length && i === Math.floor((i + 1) * switches.length / Math.max(texts.length, 1))) {
        try { await agent.switchExecutor(switches[switchAt].executor); } catch {}
        await agent.poll();
        switchAt += 1;
      }
      await agent.postMessage(texts[i], `clean-${i + 1}`);
      const run = [...kernel.runs.values()].find((row) => row.status === "running");
      if (run) kernel.complete(run.run_id, `SAY\n答${run.run_id}`);
      await agent.poll();
    }
    for (let i = 0; i < 20; i += 1) {
      for (const run of kernel.runs.values()) {
        if (run.status === "running") kernel.complete(run.run_id, `SAY\n答${run.run_id}`);
      }
      await agent.poll();
      const pending = agent.snapshot().bubbles.some((bubble) => bubble.role === "user" && (bubble.turn_state === "pending" || bubble.turn_state === "reconciling" || bubble.turn_state === "running"));
      const running = [...kernel.runs.values()].some((row) => row.status === "running");
      if (!pending && !running) break;
    }
    return visibleAnswers(agent);
  } finally {
    agent.close();
  }
}

function compareReplay({ agent, kernel, dataDir, model, seed, trace }) {
  const db = readAgentDb(dataDir);
  const modelToAgentChain = new Map();
  const agentToModelChain = new Map();
  for (const expected of model.commands) {
    const bubble = db.bubbles.find((row) => row.client_id === expected.clientId);
    assert.ok(bubble, `seed ${seed} missing bubble ${expected.clientId} after ${trace.at(-1)?.type}`);
    const command = db.commands.find((row) => row.source_message_id === bubble.id);
    assert.ok(command, `seed ${seed} missing command ${expected.clientId}`);
    assert.equal(command.state, expected.state, `seed ${seed} state ${expected.clientId} ${command.state} != ${expected.state} op=${trace.at(-1)?.type}`);
    assert.equal(command.executor_id, expected.executor, `seed ${seed} executor ${expected.clientId}`);
    if (modelToAgentChain.has(expected.chain)) {
      assert.equal(command.chain_id, modelToAgentChain.get(expected.chain), `seed ${seed} chain ${expected.clientId}`);
    } else {
      assert.equal(agentToModelChain.has(command.chain_id), false, `seed ${seed} reused chain ${expected.clientId}`);
      modelToAgentChain.set(expected.chain, command.chain_id);
      agentToModelChain.set(command.chain_id, expected.chain);
    }
    const starts = kernel.startCalls.filter((id) => id === command.client_request_id);
    assert.equal(starts.length, expected.calls, `seed ${seed} calls ${expected.clientId}`);
    if (expected.state === "cancelled") {
      assert.equal(starts.length, 0, `seed ${seed} cancelled ${expected.clientId} dispatched`);
      assert.equal(kernel.acceptedIds.includes(command.client_request_id), false);
    }
    assert.equal(kernel.acceptedIds.filter((id) => id === command.client_request_id).length <= 1, true);
  }
  const answers = visibleAnswers(agent);
  assert.deepEqual(answerCounts(answers), answerCounts(model.visibleAnswers()), `seed ${seed} visible answers op=${trace.at(-1)?.type}`);
  for (const [body, count] of Object.entries(answerCounts(answers))) {
    assert.equal(count, 1, `seed ${seed} duplicate answer ${body}`);
  }
  for (const run of db.runs) {
    const facts = kernel.itemLog.get(run.run_id) ?? [];
    const maxSeq = facts.reduce((max, item) => Math.max(max, item.seq), 0);
    assert.equal(run.items_cursor <= maxSeq, true, `seed ${seed} cursor ${run.run_id} ${run.items_cursor} > ${maxSeq}`);
  }
  const shown = new Map();
  for (const bubble of agent.snapshot().bubbles) {
    if (bubble.role !== "agent" || !bubble.body) continue;
    const key = bubble.id;
    shown.set(key, (shown.get(key) ?? 0) + 1);
    assert.equal(shown.get(key), 1);
  }
}

function visibleAnswers(agent) {
  return agent.snapshot().bubbles
    .filter((bubble) => bubble.role === "agent" && bubble.kind === "text" && /^(答|迟到)/.test(bubble.body ?? ""))
    .map((bubble) => bubble.body);
}

function answerCounts(answers) {
  const counts = {};
  for (const body of answers) counts[body] = (counts[body] ?? 0) + 1;
  return counts;
}

function readAgentDb(dataDir) {
  const db = new DatabaseSync(join(dataDir, "agent.db"));
  try {
    return {
      commands: db.prepare("SELECT * FROM commands").all(),
      bubbles: db.prepare("SELECT * FROM bubbles").all(),
      runs: db.prepare("SELECT * FROM runs").all(),
    };
  } finally {
    db.close();
  }
}

async function openReplayAgent({ dataDir, kernel, clock, createId }) {
  const agent = new PersonalAgent({
    dataDir,
    kernel,
    now: () => new Date(clock.ms),
    createId,
  });
  await agent.start();
  return agent;
}

class CommandReplayModel {
  constructor() {
    this.commands = [];
    this.executor = "inst-a";
    this.chain = 0;
    this.offline = new Set();
    this.loseNext = false;
    this.ledger = new Map();
    this.runs = new Map();
    this.answers = [];
    this.sequence = 0;
  }

  boot() {}

  enqueue(text, clientId) {
    this.commands.push({
      clientId,
      text,
      executor: this.executor,
      chain: this.chain,
      state: "queued",
      requestId: null,
      runId: null,
      calls: 0,
    });
  }

  switchTo(executor) {
    if (executor === this.executor) return;
    this.executor = executor;
    this.chain += 1;
  }

  cancel(clientId) {
    const command = this.commands.find((row) => row.clientId === clientId);
    if (command && command.state === "queued") command.state = "cancelled";
  }

  restart() {
    for (const command of this.commands) {
      if (command.state === "submitting") command.state = "reconciling";
    }
  }

  complete(runId, answer) {
    const run = this.runs.get(runId);
    if (!run) return;
    run.status = "completed";
    run.answer = answer;
    run.revision = 1;
  }

  late(runId, answer) {
    const run = this.runs.get(runId);
    if (!run) return;
    run.late = answer;
    run.revision = 2;
  }

  settle(kernel) {
    this.adopt();
    this.recover();
    this.reconcile(kernel);
    this.applyAnswers();
    this.claim(kernel);
    this.applyAnswers();
  }

  adopt() {
    if (!this.offline.has(this.executor)) return;
    const fallback = ["inst-a", "inst-b"].find((id) => !this.offline.has(id));
    if (!fallback || fallback === this.executor) return;
    this.executor = fallback;
    this.chain += 1;
  }

  recover() {
    for (const command of this.commands) {
      if (command.state === "submitting") command.state = "reconciling";
    }
  }

  reconcile(kernel) {
    for (const command of this.commands) {
      if (command.state !== "reconciling" && command.state !== "accepted") continue;
      if (command.runId) continue;
      this.dispatch(command, kernel, true);
    }
  }

  claim(kernel) {
    for (let step = 0; step < 20; step += 1) {
      const next = this.nextReady();
      if (!next) return;
      next.state = "submitting";
      this.dispatch(next, kernel, false);
    }
  }

  dispatch(command, kernel, replay) {
    command.calls += 1;
    const prior = this.ledger.get(command.requestId ?? command.clientId);
    if (prior) {
      command.state = "accepted";
      command.runId = prior.runId;
      command.requestId = prior.requestId;
      if (!this.runs.has(prior.runId)) this.runs.set(prior.runId, { ...prior, status: "running" });
      return;
    }
    if (this.offline.has(command.executor)) {
      command.state = replay ? "reconciling" : "rejected";
      return;
    }
    const requestId = command.requestId ?? `turn-${command.clientId}`;
    command.requestId = requestId;
    const runId = `run-${++this.sequence}`;
    const accepted = { requestId, runId, executor: command.executor, chain: command.chain, status: "running" };
    this.ledger.set(requestId, accepted);
    this.ledger.set(command.clientId, accepted);
    this.runs.set(runId, accepted);
    if (this.loseNext) {
      this.loseNext = false;
      command.state = "reconciling";
      return;
    }
    command.state = "accepted";
    command.runId = runId;
  }

  applyAnswers() {
    for (const run of this.runs.values()) {
      if (run.status === "completed" && run.answer && !run.shown) {
        run.shown = true;
        this.answers.push(run.answer);
      }
      if (run.late && !run.lateShown) {
        run.lateShown = true;
        this.answers.push(run.late);
      }
    }
    for (const command of this.commands) {
      if (command.runId && this.runs.get(command.runId)?.status === "completed") {
        command.state = "accepted";
      }
    }
  }

  nextReady() {
    const blocked = new Set();
    for (const command of this.commands) {
      if (command.state !== "queued") continue;
      const session = `${command.executor}\0${command.chain}`;
      if (blocked.has(session)) continue;
      if (this.offline.has(command.executor)) {
        blocked.add(session);
        continue;
      }
      if (this.chainBusy(command.chain)) {
        blocked.add(session);
        continue;
      }
      return command;
    }
    return null;
  }

  chainBusy(chain) {
    if (this.commands.some((row) => row.chain === chain && (row.state === "reconciling" || row.state === "submitting") && !row.runId)) {
      return true;
    }
    if ([...this.runs.values()].some((run) => run.chain === chain && run.status === "running")) return true;
    return [...this.runs.values()].some((run) => run.chain === chain && run.status === "completed" && !run.shown);
  }

  unconfirmed() {
    return this.commands.some((row) => (row.state === "reconciling" || row.state === "submitting") && !row.runId);
  }

  visibleAnswers() {
    return this.answers.slice();
  }
}

class ReplayKernel {
  constructor() {
    this.starts = [];
    this.startCalls = [];
    this.acceptedIds = [];
    this.runs = new Map();
    this.sequence = 0;
    this.offline = new Set();
    this.itemLog = new Map();
    this.loseNextStart = false;
    this.statusMoves = new Set();
  }

  async listExecutors() {
    return [
      { id: "inst-a", label: "DSH", interactive: true, steer: false, continue: false, cancel: false, prompts: true },
      { id: "inst-b", label: "Cursor", interactive: true, steer: false, continue: false, cancel: false, prompts: true },
    ].filter((item) => !this.offline.has(item.id));
  }

  async startRun(input) {
    this.startCalls.push(input.clientRequestId);
    const prior = this.starts.find((item) => item.clientRequestId === input.clientRequestId);
    if (prior) return prior.returned;
    if (this.offline.has(input.executorId)) {
      throw new KernelRequestError(409, "executor_unavailable", "原来的执行器暂时不能开始");
    }
    const run = {
      run_id: `run-${++this.sequence}`,
      chain_id: input.chainId,
      executor_id: input.executorId,
      status: "running",
      questions: [],
    };
    this.runs.set(run.run_id, run);
    this.starts.push({ ...input, returned: run });
    this.acceptedIds.push(input.clientRequestId);
    if (this.loseNextStart) {
      this.loseNextStart = false;
      throw new KernelRequestError(502, "unavailable", "连接中断");
    }
    return run;
  }

  async listItems(runId, after) {
    const items = (this.itemLog.get(runId) ?? []).filter((item) => item.seq > after).slice(0, 100);
    const cursor = items.length > 0 ? items[items.length - 1].seq : after;
    return { items, cursor };
  }

  async itemMoves(cursors) {
    return cursors.flatMap((cursor) => {
      const items = this.itemLog.get(cursor.runId) ?? [];
      return items.some((item) => item.seq > cursor.after) ? [cursor.runId] : [];
    });
  }

  async runMoves() {
    const ids = [...(this.statusMoves ?? [])];
    this.statusMoves = new Set();
    return ids;
  }

  pushItem(runId, item) {
    const items = this.itemLog.get(runId) ?? [];
    items.push(item);
    this.itemLog.set(runId, items);
  }

  async getRun(runId) {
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
    const run = await this.getRun(runId);
    run.status = "cancelled";
    return run;
  }

  async steerRun() {
    return { status: "delivered" };
  }

  async getInput() {
    return null;
  }

  async ensureDailyFlow() {
    return { outcome: "confirmed", id: "flow-daily", schedule: "每天 09:00" };
  }

  async answerRun() {
    return { status: "accepted" };
  }

  async getAnswer() {
    return null;
  }

  async sendReply() {
    return { accepted: true };
  }

  async listRecentThreads() {
    return [];
  }

  async listThreadActivities() {
    return { facts: [], messages: [], cursor: null };
  }

  async listScheduleDeliveries(after) {
    return { cursor: after ?? "0", deliveries: [] };
  }

  complete(runId, summary) {
    const run = this.runs.get(runId);
    run.status = "completed";
    run.summary = summary;
    run.result_kind = "message";
    run.questions = [];
    const seq = (this.itemLog.get(runId) ?? []).length + 1;
    this.pushItem(runId, { seq, kind: "result", body: { summary, revision: 1 } });
    (this.statusMoves ??= new Set()).add(runId);
  }
}

function mulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}
