const assert = require("node:assert/strict");
const { copyFile, mkdtemp, rm } = require("node:fs/promises");
const { DatabaseSync } = require("node:sqlite");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { describe, it } = require("node:test");
const { PersonalAgent } = require("../dist/agent");
const { createHttpKernel } = require("../dist/kernel");
const { ExecutionRuntime } = require("../dist/execution-runtime");

describe("architecture acceptance", () => {
  it("starts 100 sessions on one assistant without one session blocking the others", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-fair-"));
    const kernel = new FakeKernel();
    kernel.extraExecutors = Array.from({ length: 98 }, (_, index) => `inst-${index + 2}`);
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    for (let i = 0; i < 100; i += 1) {
      const executorId = i === 0 ? "inst-a" : i === 1 ? "inst-b" : `inst-${i}`;
      await agent.switchExecutor(executorId);
      await agent.postMessage(`会话 ${i}`, `fair-${i}`);
    }
    assert.equal(kernel.starts.length, 100);
    for (let i = 0; i < 100; i += 1) {
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.client_id === `fair-${i}` && bubble.turn_state === "running"), true, `session ${i}`);
    }
    agent.close();
  });

  it("keeps 100 ready chains moving when some reads hang and some executors stay offline", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-mix-"));
    const kernel = new FakeKernel();
    kernel.extraExecutors = Array.from({ length: 98 }, (_, index) => `inst-${index + 2}`);
    let clock = new Date("2026-12-16T07:00:00.000Z");
    const agent = new PersonalAgent({ dataDir, kernel, now: () => clock });
    await agent.start();
    for (let i = 0; i < 100; i += 1) {
      const executorId = i === 0 ? "inst-a" : i === 1 ? "inst-b" : `inst-${i}`;
      await agent.switchExecutor(executorId);
      await agent.postMessage(`混合 ${i}`, `mix-${i}`);
    }
    const hungId = kernel.starts[0].returned.run_id;
    let release;
    kernel.holdGetRun = new Promise((resolve) => { release = resolve; });
    kernel.holdGetRunId = hungId;
    kernel.offline.add("inst-b");
    const observing = agent.poll();
    await waitFor(() => kernel.getRunHeld);
    clock = new Date(clock.getTime() + 60_000);
    await agent.poll();
    for (let i = 2; i < 100; i += 1) {
      assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.client_id === `mix-${i}` && bubble.turn_state === "running"), true, `chain ${i}`);
    }
    assert.equal(kernel.peakGetRun > 1, true);
    release();
    kernel.holdGetRun = null;
    kernel.holdGetRunId = null;
    await observing;
    agent.close();
  });

  it("recovers the original start after a crash between claim and receipt", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    let release;
    kernel.holdStart = new Promise((resolve) => { release = resolve; });
    const pending = agent.acceptMessage("先占住", "crash-claim").then(() => agent.poll());
    await waitFor(() => kernel.holdStarted);
    const snapshot = join(dataDir, "crash-claim.db");
    await snapshotAgentDb(dataDir, snapshot);
    release();
    kernel.holdStart = null;
    await pending;
    const requestId = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "crash-claim").client_request_id;
    agent.close();

    await restoreAgentDb(dataDir, snapshot);
    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "crash-claim").client_request_id, requestId);
    assert.equal(kernel.starts.filter((item) => item.clientRequestId === requestId).length, 1);
    restarted.close();
  });

  it("recovers an accepted start whose local run row was lost", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    const afterAccept = join(dataDir, "crash-accept.db");
    kernel.afterStartAccepted = () => snapshotAgentDb(dataDir, afterAccept);
    await agent.postMessage("已经接受", "crash-accept");
    const requestId = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "crash-accept").client_request_id;
    agent.close();
    kernel.afterStartAccepted = null;

    await restoreAgentDb(dataDir, afterAccept);
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.exec("DELETE FROM runs");
    db.close();

    const restarted = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await restarted.start();
    await restarted.poll();
    assert.equal(kernel.starts.filter((item) => item.clientRequestId === requestId).length, 1);
    assert.equal(restarted.snapshot().bubbles.find((bubble) => bubble.client_id === "crash-accept").turn_state, "running");
    restarted.close();
  });

  it("opens an old database that has messages but no command tables", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-upgrade-"));
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    db.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE bubbles (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        client_id TEXT,
        task_id TEXT,
        turn_state TEXT NOT NULL,
        note TEXT,
        client_request_id TEXT,
        steer_run_id TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO meta (key, value) VALUES ('executor_id', 'inst-a');
      INSERT INTO meta (key, value) VALUES ('front_chain', 'front-old');
      INSERT INTO bubbles (id, role, kind, body, client_id, turn_state, created_at)
        VALUES ('old-1', 'user', 'text', '旧库消息', 'old-1', 'pending', '2026-12-16T07:00:00.000Z');
    `);
    db.close();

    const kernel = new FakeKernel();
    const agent = new PersonalAgent({
      dataDir,
      kernel,
      now: () => new Date("2026-12-16T07:00:00.000Z"),
    });
    await agent.start();
    assert.equal(kernel.starts.length, 1);
    assert.equal(kernel.starts[0].task.includes("旧库消息"), true);
    agent.close();
  });

  it("aborts the kernel HTTP call when the runtime cancels the key", async () => {
    let sawSignal = false;
    const kernel = createHttpKernel({
      origin: "http://127.0.0.1:9",
      personalKey: "test-key",
      fetch: async (_url, init) => {
        sawSignal = Boolean(init?.signal);
        await new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        });
      },
    });
    const runtime = new ExecutionRuntime();
    const pending = runtime.invoke("start:abort", () => kernel.startRun({
      chainId: "front-1",
      executorId: "inst-a",
      task: "abort",
      clientRequestId: "turn-abort",
    }));
    await waitFor(() => sawSignal);
    runtime.cancel("start:abort");
    await assert.rejects(pending, /aborted/);
  });
});

async function openAgent() {
  const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-accept-"));
  const kernel = new FakeKernel();
  const agent = new PersonalAgent({
    dataDir,
    kernel,
    now: () => new Date("2026-12-16T07:00:00.000Z"),
  });
  await agent.start();
  return { agent, kernel, dataDir };
}

async function snapshotAgentDb(dataDir, dest) {
  const db = new DatabaseSync(join(dataDir, "agent.db"));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
  return copyFile(join(dataDir, "agent.db"), dest);
}

async function restoreAgentDb(dataDir, snapshot) {
  await copyFile(snapshot, join(dataDir, "agent.db"));
  await rm(join(dataDir, "agent.db-wal"), { force: true });
  await rm(join(dataDir, "agent.db-shm"), { force: true });
}

async function waitFor(check, rounds = 80) {
  for (let i = 0; i < rounds; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
}

class FakeKernel {
  constructor() {
    this.starts = [];
    this.runs = new Map();
    this.sequence = 0;
    this.extraExecutors = [];
    this.offline = new Set();
    this.activeGetRun = 0;
    this.peakGetRun = 0;
    this.statusMoves = new Set();
  }

  async clientTools() {
    return true;
  }

  async listExecutors() {
    return [
      { id: "inst-a", label: "DSH", interactive: true, steer: false, continue: false, cancel: false, prompts: true, client_tools: true },
      { id: "inst-b", label: "Cursor", interactive: true, steer: true, continue: true, cancel: true, prompts: true, client_tools: true },
      ...this.extraExecutors.map((id) => (
        { id, label: id, interactive: true, steer: true, continue: true, cancel: true, prompts: true, client_tools: true }
      )),
    ].filter((item) => !this.offline.has(item.id));
  }

  async startRun(input) {
    if (this.holdStart) {
      this.holdStarted = true;
      await this.holdStart;
      this.holdStart = null;
    }
    const prior = this.starts.find((item) => item.clientRequestId === input.clientRequestId);
    if (prior) return prior.returned;
    const run = {
      run_id: `run-${++this.sequence}`,
      chain_id: input.chainId,
      executor_id: input.executorId,
      status: "running",
      questions: [],
      pending_calls: [],
    };
    this.runs.set(run.run_id, run);
    this.starts.push({ ...input, returned: run });
    if (this.afterStartAccepted) await this.afterStartAccepted();
    return run;
  }

  async listItems() {
    return { items: [], cursor: 0 };
  }

  async itemMoves() {
    return [];
  }

  async runMoves() {
    const ids = [...this.statusMoves];
    this.statusMoves.clear();
    return ids;
  }

  async getRun(runId) {
    this.activeGetRun += 1;
    this.peakGetRun = Math.max(this.peakGetRun, this.activeGetRun);
    try {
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
    } finally {
      this.activeGetRun -= 1;
    }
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
}
