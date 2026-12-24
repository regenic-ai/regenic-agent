const assert = require("node:assert/strict");
const { existsSync, readFileSync } = require("node:fs");
const { mkdtemp } = require("node:fs/promises");
const { createServer } = require("node:http");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { describe, it } = require("node:test");
const { PersonalAgent } = require("../dist/agent");
const { createHttpKernel, readScheduleDeliveries } = require("../dist/kernel");
const { AgentStore } = require("../dist/store");

describe("outcome projection", () => {
  it("T10 replaces one empty notice with a late verified reply and does not replay actions", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看空结果", "t10-empty");
    const runId = kernel.starts[0].returned.run_id;
    kernel.runs.get(runId).status = "completed";
    kernel.runs.get(runId).summary = "";
    kernel.runs.get(runId).result_kind = "empty";
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === `b-${runId}-close`).length, 1);
    kernel.pushItem(runId, { seq: 1, kind: "transcript", body: { activity: "working", text: "heartbeat" } });
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.body === "heartbeat"), false);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === `b-${runId}-close`).length, 1);
    kernel.pushItem(runId, {
      seq: 2,
      kind: "result",
      body: {
        summary: "补回的回答\nTASK 不该重放\n不要做\nREMEMBER rule\n不该记住",
        evidence_event_ids: ["m-t10"],
        revision: 1,
        source: { thread_id: "sess-t10" },
      },
    });
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("补回的回答")).length, 1);
    assert.equal(agent.snapshot().bubbles.some((bubble) => bubble.id === `b-${runId}-close`), false);
    assert.equal(agent.snapshot().bubbles.some((bubble) => (bubble.body ?? "").includes("这一轮没有新的回答")), false);
    assert.equal(agent.snapshot().tasks.length, 0);
    assert.equal(memoryText(dataDir).includes("不该记住"), false);
    const starts = kernel.starts.length;
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
    await restarted.start();
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("补回的回答")).length, 1);
    assert.equal(restarted.snapshot().bubbles.some((bubble) => bubble.id === `b-${runId}-close`), false);
    assert.equal(restarted.snapshot().tasks.length, 0);
    assert.equal(memoryText(dataDir).includes("不该记住"), false);
    assert.equal(kernel.starts.length, starts);
    restarted.close();
  });

  it("T11 ignores truncated TASK and REMEMBER on front and background runs", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看截断", "t11-front");
    const frontId = kernel.starts[0].returned.run_id;
    kernel.runs.get(frontId).status = "completed";
    kernel.runs.get(frontId).summary = "SAY\n半句\nTASK 别执行\n不要做\nREMEMBER rule\n前台不该记";
    kernel.runs.get(frontId).result_kind = "truncated";
    kernel.runs.get(frontId).result_reason = "max-tokens";
    await agent.poll();
    await agent.postMessage("汇总一下", "t11-task");
    kernel.pending(kernel.starts[kernel.starts.length - 1].returned.run_id, "start_task", {"title": "汇总发票", "instruction": "读报销"});
    await agent.poll();
    kernel.complete(kernel.starts[kernel.starts.length - 1].returned.run_id, "我去汇总");
    await agent.poll();
    const taskRun = kernel.starts[kernel.starts.length - 1].returned.run_id;
    kernel.runs.get(taskRun).status = "completed";
    kernel.runs.get(taskRun).summary = "SAY\n半句后台\nTASK 后台别执行\n不要做\nREMEMBER rule\n后台不该记";
    kernel.runs.get(taskRun).result_kind = "truncated";
    kernel.runs.get(taskRun).result_reason = "max-tokens";
    await agent.poll();
    assert.equal(agent.snapshot().tasks.some((task) => (task.title ?? "").includes("别执行")), false);
    assert.equal(memoryText(dataDir).includes("不该记"), false);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === `b-${frontId}-empty`).length, 0);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.id === `b-${taskRun}-empty`).length, 0);
    assert.equal(agent.snapshot().bubbles.filter((bubble) => (bubble.body ?? "").includes("回答已截断")).length >= 1, true);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
    await restarted.start();
    assert.equal(restarted.snapshot().tasks.some((task) => (task.title ?? "").includes("别执行")), false);
    assert.equal(memoryText(dataDir).includes("不该记"), false);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.id === `b-${frontId}-empty`).length, 0);
    restarted.close();
  });

  it("T12 keeps identical text on two turns, applies the latest revision, and does not guess an unknown source", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("第一轮", "t12-a");
    const first = kernel.starts[0].returned.run_id;
    kernel.complete(first, "同一句");
    kernel.runs.get(first).result_kind = "message";
    kernel.runs.get(first).source_thread_id = "sess-t12";
    await agent.poll();
    await agent.postMessage("第二轮", "t12-b");
    const second = kernel.starts[1].returned.run_id;
    kernel.complete(second, "同一句");
    kernel.runs.get(second).result_kind = "message";
    kernel.runs.get(second).source_thread_id = "sess-t12";
    await agent.poll();
    await agent.postMessage("修订", "t12-rev");
    const revised = kernel.starts[2].returned.run_id;
    kernel.complete(revised, "");
    kernel.runs.get(revised).source_thread_id = "sess-t12";
    await agent.poll();
    kernel.pushItem(revised, {
      seq: 1,
      kind: "result",
      body: { summary: "第一版", evidence_event_ids: ["m-t12"], revision: 1 },
    });
    kernel.pushItem(revised, {
      seq: 2,
      kind: "result",
      body: { summary: "第三版", evidence_event_ids: ["m-t12"], revision: 3 },
    });
    kernel.pushItem(revised, {
      seq: 3,
      kind: "result",
      body: { summary: "第二版不该留下", evidence_event_ids: ["m-t12"], revision: 2 },
    });
    await agent.poll();
    kernel.pushThreadEvent("sess-t12", assistantLine("unknown-t12", "来源不明的同一句", undefined, "2026-12-18T04:00:00.000Z"));
    await agent.poll();
    const answers = agent.snapshot().bubbles.filter((bubble) => bubble.role === "agent" && bubble.kind === "text" && bubble.id !== "welcome");
    assert.equal(answers.filter((bubble) => bubble.body === "同一句").length, 2);
    assert.equal(answers.some((bubble) => bubble.body === "第三版"), true);
    assert.equal(answers.some((bubble) => bubble.body === "第二版不该留下"), false);
    const unknown = agent.snapshot().bubbles.find((bubble) => bubble.id === "b-src-unknown-t12");
    assert.equal(unknown.kind, "source");
    assert.match(unknown.note ?? "", /未归属/);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
    await restarted.start();
    const again = restarted.snapshot().bubbles.filter((bubble) => bubble.role === "agent" && bubble.kind === "text" && bubble.id !== "welcome");
    assert.equal(again.filter((bubble) => bubble.body === "同一句").length, 2);
    assert.equal(again.some((bubble) => bubble.body === "第三版"), true);
    restarted.close();
  });

  it("T13 replays multi-page items and deliveries after a projection crash without skipping or repeating", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看分页", "t13-page");
    const runId = kernel.starts[0].returned.run_id;
    const destination = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t13-page").id;
    for (let seq = 1; seq <= 100; seq += 1) {
      kernel.pushItem(runId, { seq, kind: "transcript", body: { activity: "working" } });
    }
    kernel.pushItem(runId, {
      seq: 101,
      kind: "result",
      body: { summary: "分页回答", evidence_event_ids: ["m-t13"], revision: 1, result_kind: "message" },
    });
    kernel.complete(runId, "");
    kernel.deliveryPage = 1;
    kernel.pushDelivery({
      key: "daily/t13-1",
      schedule_id: "daily",
      run_id: "run-t13-1",
      destination_id: destination,
      request_id: destination,
      app_id: "regenic.agent",
      body: "第一页报告",
      disposition: "notify",
      result_kind: "message",
    });
    kernel.pushDelivery({
      key: "daily/t13-2",
      schedule_id: "daily",
      run_id: "run-t13-2",
      destination_id: destination,
      request_id: destination,
      app_id: "regenic.agent",
      body: "第二页报告",
      disposition: "notify",
      result_kind: "truncated",
    });
    const original = AgentStore.prototype.transaction;
    let crash = true;
    AgentStore.prototype.transaction = function crashOnce(work) {
      if (crash) {
        crash = false;
        throw new Error("crash-mid-projection");
      }
      return original.call(this, work);
    };
    try {
      await agent.poll();
    } catch (error) {
      assert.match(String(error && error.message), /crash-mid-projection/);
    } finally {
      AgentStore.prototype.transaction = original;
    }
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
    await restarted.start();
    await restarted.poll();
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body === "分页回答").length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => (bubble.body ?? "").includes("第一页报告")).length, 1);
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => (bubble.body ?? "").includes("第二页报告")).length, 1);
    const db = new DatabaseSync(join(dataDir, "agent.db"));
    const run = db.prepare("SELECT items_cursor, result_kind FROM runs WHERE run_id = ?").get(runId);
    const deliveries = db.prepare("SELECT key, result_kind, feed_seq, shown FROM deliveries ORDER BY feed_seq").all();
    const cursor = db.prepare("SELECT value FROM meta WHERE key = ?").get("delivery_cursor");
    db.close();
    assert.equal(run.items_cursor >= 101, true);
    assert.equal(deliveries.length, 2);
    assert.equal(deliveries[0].result_kind, "message");
    assert.equal(deliveries[1].result_kind, "truncated");
    assert.equal(deliveries.every((row) => row.shown === 1 && row.feed_seq > 0), true);
    assert.equal(Number(cursor?.value ?? 0) >= 2, true);
    restarted.close();
  });

  it("T14 reminds once for the last consecutive failures after a quiet success", async () => {
    const { agent, kernel, dataDir } = await openAgent();
    await agent.postMessage("看连续失败", "t14-dest");
    const runId = kernel.starts[0].returned.run_id;
    kernel.complete(runId, "收到");
    kernel.runs.get(runId).result_kind = "message";
    await agent.poll();
    const destination = agent.snapshot().bubbles.find((bubble) => bubble.client_id === "t14-dest").id;
    const fact = (key, run, disposition, body, resultKind) => ({
      key,
      schedule_id: "daily",
      run_id: run,
      destination_id: destination,
      request_id: destination,
      app_id: "regenic.agent",
      body,
      disposition,
      result_kind: resultKind,
    });
    kernel.pushDelivery(fact("daily/t14-fail-1", "run-t14-1", "failed", "failed", "error"));
    kernel.pushDelivery(fact("daily/t14-quiet", "run-t14-q", "quiet", "QUIET", "quiet"));
    kernel.pushDelivery(fact("daily/t14-fail-2", "run-t14-2", "failed", "failed", "error"));
    kernel.pushDelivery(fact("daily/t14-fail-3", "run-t14-3", "failed", "failed", "error"));
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("连续失败：")).length, 1);
    kernel.deliveryLog.reverse();
    await agent.poll();
    assert.equal(agent.snapshot().bubbles.filter((bubble) => bubble.body.includes("连续失败：")).length, 1);
    agent.close();
    const restarted = new PersonalAgent({ dataDir, kernel, now: () => new Date("2026-12-16T07:00:00.000Z") });
    await restarted.start();
    await restarted.poll();
    assert.equal(restarted.snapshot().bubbles.filter((bubble) => bubble.body.includes("连续失败：")).length, 1);
    restarted.close();
  });

  it("maps result_kind, seq, and cursor through the HTTP delivery reader", async () => {
    const page = readScheduleDeliveries({
      cursor: "2",
      deliveries: [
        {
          key: "daily/http-1",
          schedule_id: "daily",
          run_id: "run-http-1",
          destination_id: "dest-1",
          body: "可见报告",
          disposition: "notify",
          result_kind: "message",
          seq: 1,
        },
        {
          key: "daily/http-2",
          schedule_id: "daily",
          run_id: "run-http-2",
          destination_id: "dest-1",
          body: "半句",
          disposition: "notify",
          result_kind: "truncated",
          seq: 2,
        },
      ],
    }, null);
    assert.equal(page.status, "page");
    assert.equal(page.cursor, "2");
    assert.equal(page.deliveries[0].result_kind, "message");
    assert.equal(page.deliveries[0].seq, 1);
    assert.equal(page.deliveries[1].result_kind, "truncated");
    assert.equal(page.deliveries[1].seq, 2);

    const server = createServer((request, response) => {
      if (request.url === "/v1/me/schedule-deliveries") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          cursor: "2",
          deliveries: page.deliveries,
        }));
        return;
      }
      if (request.url === "/v1/me/runs/run-http") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          run_id: "run-http",
          chain_id: "front",
          executor_id: "inst-a",
          status: "completed",
          result: { kind: "message", summary: "HTTP 回答" },
          questions: [],
        }));
        return;
      }
      if (request.url?.startsWith("/v1/me/runs/run-http/items")) {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({
          cursor: 1,
          items: [{ seq: 1, kind: "result", body: { summary: "HTTP 回答", revision: 1 } }],
        }));
        return;
      }
      response.statusCode = 404;
      response.end();
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const kernel = createHttpKernel({ origin, personalKey: "test-key" });
    try {
      const deliveries = await kernel.listScheduleDeliveries(null);
      assert.equal(deliveries.status, "page");
      assert.equal(deliveries.cursor, "2");
      assert.equal(deliveries.deliveries[1].result_kind, "truncated");
      const snapshot = await kernel.getRun("run-http");
      assert.equal(snapshot.result_kind, "message");
      const items = await kernel.listItems("run-http", 0);
      assert.equal(items.cursor, 1);
      assert.equal(items.items[0].seq, 1);
      assert.equal(items.items[0].body.revision, 1);
    } finally {
      kernel.close?.();
      server.close();
    }
  });
});

async function openAgent() {
  const dataDir = await mkdtemp(join(tmpdir(), "regenic-agent-outcome-"));
  const kernel = new FakeKernel();
  const agent = new PersonalAgent({
    dataDir,
    kernel,
    now: () => new Date("2026-12-16T07:00:00.000Z"),
  });
  await agent.start();
  return { agent, kernel, dataDir };
}

function memoryText(dataDir) {
  return ["about.md", "rules.md", "log.md"].map((name) => {
    const path = join(dataDir, name);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  }).join("\n");
}

function assistantLine(id, text, requestId, at) {
  return {
    record_class: "utterance",
    purpose: "message",
    kind: "assistant",
    direction: "inbound",
    request_id: requestId,
    body_text: text,
    event: { id, ingested_at: at, occurred_at: at },
  };
}

class FakeKernel {
  constructor() {
    this.starts = [];
    this.runs = new Map();
    this.sequence = 0;
    this.itemLog = new Map();
    this.deliveryLog = [];
    this.activityLog = [];
    this.statusMoves = new Set();
  }

  async clientTools() {
    return true;
  }

  async listExecutors() {
    return [
      { id: "inst-a", label: "DSH", interactive: true, steer: false, continue: false, cancel: false, prompts: true, client_tools: true },
    ];
  }

  async startRun(input) {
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
    const ids = [...this.statusMoves];
    this.statusMoves.clear();
    return ids;
  }

  pushItem(runId, item) {
    const items = this.itemLog.get(runId) ?? [];
    items.push(item);
    this.itemLog.set(runId, items);
  }

  async listScheduleDeliveries(after) {
    const seq = Number(after ?? "0");
    const page = this.deliveryLog.filter((item) => item.seq > seq).slice(0, this.deliveryPage ?? this.deliveryLog.length);
    const cursor = page.length > 0 ? String(page[page.length - 1].seq) : (after ?? "0");
    return { cursor, deliveries: page.map((delivery) => delivery) };
  }

  pushDelivery(delivery) {
    this.deliveryLog.push({ seq: this.deliveryLog.length + 1, ...delivery });
  }

  async getRun(runId) {
    const run = this.runs.get(runId);
    if (!run) {
      const error = new Error("missing");
      error.httpStatus = 404;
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

  async answerRun(runId, input) {
    if (input?.callId) this.settleCall(runId, input.callId);
    return { status: "accepted" };
  }

  settleCall(runId, callId) {
    const run = this.runs.get(runId);
    if (!run) return;
    run.pending_calls = (run.pending_calls ?? []).filter((call) => call.call_id !== callId);
    if (run.pending_calls.length === 0 && run.status === "waiting_human" && (run.questions ?? []).length === 0) {
      run.status = "running";
      this.statusMoves.add(runId);
    }
  }

  pending(runId, name, args) {
    const run = this.runs.get(runId);
    this.callSeq = (this.callSeq ?? 0) + 1;
    const call = {
      call_id: `call-${this.callSeq}`,
      run_id: runId,
      name,
      arguments: args,
      created_at: "2026-12-24T00:00:00.000Z",
    };
    run.status = "waiting_human";
    run.pending_calls = [...(run.pending_calls ?? []), call];
    this.statusMoves.add(runId);
    return call;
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

  async listThreadActivities(threadId, after) {
    const { readThreadActivityPage } = require("../dist/kernel");
    const rows = this.activityLog.filter((row) => row.thread_id === threadId).filter((row) => {
      if (!after) return true;
      const at = row.event && row.event.ingested_at;
      const id = row.event && row.event.id;
      return at > after.at || (at === after.at && id > after.id);
    });
    return readThreadActivityPage(rows);
  }

  pushThreadEvent(threadId, row) {
    this.activityLog.push({ thread_id: threadId, ...row });
  }

  complete(runId, summary) {
    const run = this.runs.get(runId);
    run.status = "completed";
    run.summary = summary;
    run.questions = [];
    run.pending_calls = [];
    this.statusMoves.add(runId);
  }
}
