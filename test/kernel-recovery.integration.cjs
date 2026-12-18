const assert = require("node:assert/strict");
const { existsSync } = require("node:fs");
const { mkdir } = require("node:fs/promises");
const { join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { describe, it } = require("node:test");

const repo = process.env.REGENIC_REPO;
const harnessPath = repo ? join(repo, "apps/api/test/personal-api-harness.cjs") : "";
const harness = harnessPath && existsSync(harnessPath) ? require(harnessPath) : null;
if ((process.env.CI === "true" || process.env.CI === "1") && !harness) {
  throw new Error("CI requires REGENIC_REPO to point at a kernel checkout");
}
const { PersonalAgent } = require("../dist/agent");
const { createHttpKernel } = require("../dist/kernel");
const { agentPageHtml } = require("../dist/page");

describe("sealed DSH answer through the real kernel", { skip: harness ? false : "set REGENIC_REPO to a kernel checkout" }, () => {
  it("keeps a sealed turn's late reply labeled after a later run and a restart", { timeout: 90_000 }, async () => {
    const root = await harness.createRoot();
    const dsh = await harness.startDshWebStub();
    const database = join(root, "authority.db");
    const { app, origin } = await harness.startPersonalApi(database, join(root, "blobs"), {
      REGENIC_CONNECTOR_PULL_MS: "400",
    });
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    const kernel = createHttpKernel({ origin, personalKey: harness.PERSONAL_API_KEY });
    let closed = false;
    const agent = new PersonalAgent({
      dataDir: agentDir,
      kernel,
      now: () => new Date("2026-12-18T04:00:00.000Z"),
    });
    try {
      const installed = await post(origin, "/v1/me/connectors", {
        connector_type: "dsh-session",
        config: { transport: "web", base_url: dsh.origin },
      });
      assert.equal(installed.status, 201, JSON.stringify(installed.body));
      await agent.start();
      await agent.postMessage("CASE-SEAL 先看这一轮", "seal-1");
      const prompt = await waitFor(dsh.prompts, (items) => items.find((item) => JSON.stringify(item).includes("CASE-SEAL")));
      const request = prompt.payload?.args?.request;
      assert.equal(typeof request?.requestId, "string");
      assert.equal(typeof request?.sessionId, "string");
      const sessionId = request.sessionId;
      const threadId = `dsh:${sessionId}`;
      dsh.push(sessionId, turn("turn/start", 10, { turn: 1 }));
      dsh.push(sessionId, turn("user/message", 11, {
        content: [{ type: "text", text: "CASE-SEAL 先看这一轮" }],
        source: { kind: "user", rpcId: request.requestId },
      }));
      dsh.push(sessionId, turn("turn/end", 12, { turn: 1, reason: { kind: "completed" } }));
      ageRuns(database);
      await waitForInbox(origin, `${sessionId}:12`);
      const runId = await waitForAgent(agent, () => readRunId(agentDir));
      let sealed = false;
      const sealStarted = Date.now();
      while (Date.now() - sealStarted < 20_000) {
        const run = await kernel.getRun(runId);
        if (run.source_thread_id === threadId && (run.status === "completed" || run.status === "failed" || run.status === "cancelled")) {
          sealed = true;
          break;
        }
        await delay(250);
      }
      await agent.poll();
      assert.equal(sealed, true);
      assert.equal(readRunCount(agentDir), 1);
      assert.equal(agent.snapshot().bubbles.some((item) => item.body.includes("补回的回答")), false);
      assert.equal(agent.snapshot().bubbles.some((item) => item.body === "Still working."), false);
      await agent.postMessage("CASE-NEXT 下一件", "seal-2");
      await waitFor(dsh.prompts, (items) => items.find((item) => JSON.stringify(item).includes("CASE-NEXT")));
      dsh.push(sessionId, turn("assistant/message", 13, {
        turn: 1,
        message: { content: [{ type: "text", text: "补回的回答" }] },
      }));
      ageRuns(database);
      await waitForInbox(origin, "补回的回答");
      agent.close();
      closed = true;
      const restarted = new PersonalAgent({
        dataDir: agentDir,
        kernel,
        now: () => new Date("2026-12-18T04:05:00.000Z"),
      });
      try {
        await restarted.start();
        await waitForAgent(restarted, () => {
          const shown = restarted.snapshot().bubbles.filter((item) => item.body.includes("补回的回答"));
          return shown.length === 1 ? true : undefined;
        });
        const snapshot = restarted.snapshot();
        const shown = snapshot.bubbles.filter((item) => item.body.includes("补回的回答"));
        assert.equal(shown.length, 1);
        assert.equal(shown[0].kind, "source");
        assert.equal(shown[0].role, "system");
        assert.equal(shown[0].note, "来源会话，未归属到某一轮");
        assert.equal(snapshot.sessions.some((item) => item.thread_id === threadId), true);
        assert.equal(snapshot.bubbles.filter((item) => item.role !== "user" && item.body.includes("CASE-SEAL")).length, 0);
        assert.equal(snapshot.bubbles.some((item) => item.body === "Still working."), false);
        assert.equal(readRunCount(agentDir), 2);
        assert.match(agentPageHtml(), /打开原会话/);
        assert.match(agentPageHtml(), /data-thread/);
        await restarted.poll();
        assert.equal(restarted.snapshot().bubbles.filter((item) => item.body.includes("补回的回答")).length, 1);
        assert.equal(readRunCount(agentDir), 2);
      } finally {
        restarted.close();
      }
    } finally {
      if (!closed) agent.close();
      await app.close();
      await dsh.close();
    }
  });

  it("shows an assistant line from the source session once, without a second run", { timeout: 60_000 }, async () => {
    const root = await harness.createRoot();
    const dsh = await harness.startDshWebStub();
    const database = join(root, "authority.db");
    const { app, origin } = await harness.startPersonalApi(database, join(root, "blobs"), {
      REGENIC_CONNECTOR_PULL_MS: "400",
    });
    const agentDir = join(root, "agent");
    await mkdir(agentDir, { recursive: true });
    const kernel = createHttpKernel({ origin, personalKey: harness.PERSONAL_API_KEY });
    let closed = false;
    const agent = new PersonalAgent({
      dataDir: agentDir,
      kernel,
      now: () => new Date("2026-12-18T05:00:00.000Z"),
    });
    try {
      const installed = await post(origin, "/v1/me/connectors", {
        connector_type: "dsh-session",
        config: { transport: "web", base_url: dsh.origin },
      });
      assert.equal(installed.status, 201, JSON.stringify(installed.body));
      await agent.start();
      await agent.postMessage("CASE-VISIBLE 看一下", "visible-1");
      const prompt = await waitFor(dsh.prompts, (items) => items.find((item) => JSON.stringify(item).includes("CASE-VISIBLE")));
      const sessionId = prompt.payload?.args?.request?.sessionId;
      assert.equal(typeof sessionId, "string");
      dsh.push(sessionId, turn("turn/start", 10, { turn: 1 }));
      dsh.push(sessionId, turn("user/message", 11, {
        content: [{ type: "text", text: "CASE-VISIBLE 看一下" }],
        source: { kind: "user", rpcId: "echo-rpc" },
      }));
      dsh.push(sessionId, turn("tool/call", 14, { name: "Read", args: { path: "a.ts" } }));
      dsh.push(sessionId, turn("assistant/message", 12, {
        turn: 1,
        message: { content: [{ type: "text", text: "可见回答" }] },
      }));
      dsh.push(sessionId, turn("turn/end", 13, { turn: 1, reason: { kind: "completed" } }));
      ageRuns(database);
      await waitForInbox(origin, "可见回答");
      await waitForAgent(agent, () => {
        const shown = agent.snapshot().bubbles.filter((item) => item.kind === "source" && item.body === "可见回答");
        return shown.length === 1 ? true : undefined;
      });
      const snapshot = agent.snapshot();
      const answer = snapshot.bubbles.filter((item) => item.body === "可见回答");
      assert.equal(answer.length, 1);
      assert.equal(answer[0].kind, "source");
      assert.equal(answer[0].role, "system");
      assert.equal(answer[0].note, "来源会话，未归属到某一轮");
      assert.equal(snapshot.bubbles.filter((item) => item.role !== "user" && item.body.includes("CASE-VISIBLE 看一下")).length, 0);
      assert.equal(snapshot.bubbles.some((item) => item.kind === "source" && item.body.includes("用下面的行首回复")), false);
      assert.equal(snapshot.bubbles.some((item) => item.body === "Still working."), false);
      assert.equal(dsh.prompts.length, 1);
      dsh.push(sessionId, turn("assistant/message", 15, {
        turn: 2,
        message: { content: [{ type: "text", text: "后到的回答" }] },
      }));
      ageRuns(database);
      await waitForInbox(origin, "后到的回答");
      await waitForAgent(agent, () => {
        const late = agent.snapshot().bubbles.filter((item) => item.kind === "source" && item.body === "后到的回答");
        return late.length === 1 ? true : undefined;
      });
      assert.equal(agent.snapshot().bubbles.filter((item) => item.kind === "source" && item.body === "可见回答").length, 1);
      assert.equal(dsh.prompts.length, 1);
      agent.close();
      closed = true;
      const restarted = new PersonalAgent({
        dataDir: agentDir,
        kernel,
        now: () => new Date("2026-12-18T05:05:00.000Z"),
      });
      try {
        await restarted.start();
        assert.equal(restarted.snapshot().bubbles.filter((item) => item.kind === "source" && item.body === "可见回答").length, 1);
        assert.equal(restarted.snapshot().bubbles.filter((item) => item.kind === "source" && item.body === "后到的回答").length, 1);
        assert.equal(dsh.prompts.length, 1);
      } finally {
        restarted.close();
      }
    } finally {
      if (!closed) agent.close();
      await app.close();
      await dsh.close();
    }
  });
});

function turn(type, seq, data) {
  return { type, seq, time: Date.parse("2026-12-18T04:00:00.000Z") + seq, data };
}

function readRunCount(agentDir) {
  const db = new DatabaseSync(join(agentDir, "agent.db"));
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE role = 'front'").get();
    return row?.n ?? 0;
  } finally {
    db.close();
  }
}

function readRunId(agentDir) {
  const db = new DatabaseSync(join(agentDir, "agent.db"));
  try {
    const row = db.prepare("SELECT run_id FROM runs WHERE role = 'front' ORDER BY rowid DESC LIMIT 1").get();
    return row?.run_id;
  } finally {
    db.close();
  }
}

function readSource(agentDir) {
  const db = new DatabaseSync(join(agentDir, "agent.db"));
  try {
    const row = db.prepare("SELECT source_thread_id FROM runs WHERE role = 'front' ORDER BY rowid DESC LIMIT 1").get();
    return row?.source_thread_id;
  } finally {
    db.close();
  }
}

async function waitForInbox(origin, externalId) {
  const started = Date.now();
  while (Date.now() - started < 20_000) {
    const response = await fetch(`${origin}/v1/me/inbox`, {
      headers: { "x-regenic-personal-key": harness.PERSONAL_API_KEY },
    });
    const body = await response.json();
    if (Array.isArray(body) && body.some((item) => item.event?.external_id === externalId || item.body_text === externalId)) return;
    await delay(200);
  }
  throw new Error(`inbox never stored ${externalId}`);
}

function ageRuns(database) {
  const old = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const db = new DatabaseSync(database);
  try {
    db.prepare("UPDATE work_runs SET created_at = ?").run(old);
    db.prepare("UPDATE work_items SET created_at = ?").run(old);
  } finally {
    db.close();
  }
}

async function waitFor(items, read) {
  const started = Date.now();
  while (Date.now() - started < 20_000) {
    const found = read(items);
    if (found) return found;
    await delay(100);
  }
  throw new Error("timed out waiting for the DSH prompt");
}

async function waitForAgent(agent, read) {
  const started = Date.now();
  while (Date.now() - started < 25_000) {
    await agent.poll();
    const found = read();
    if (found) return found;
    await delay(250);
  }
  const bubbles = agent.snapshot().bubbles.map((item) => item.body).join("\n");
  throw new Error(`timed out waiting for the assistant\n${bubbles}`);
}

async function post(origin, path, body) {
  const response = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-regenic-personal-key": harness.PERSONAL_API_KEY,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : undefined };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
