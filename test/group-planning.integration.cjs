const assert = require("node:assert/strict");
const { it } = require("node:test");
const { createServer } = require("node:http");
const { join } = require("node:path");
const { existsSync } = require("node:fs");
const { PersonalAgent } = require("../dist/agent");
const { startAgentServer } = require("../dist/server");
const { createHttpKernel } = require("../dist/kernel");
const repo = process.env.REGENIC_REPO;
const api = repo && join(repo, "apps/api");
const harness =
  api && existsSync(join(api, "test/personal-api-harness.cjs"))
    ? require(join(api, "test/personal-api-harness.cjs"))
    : null;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

it(
  "creates a plan via Core MCP, restarts before approval, runs parallel workers and delivers exactly once",
  { skip: !harness, timeout: 30000 },
  async () => {
    const root = await harness.createRoot();
    const { app, origin } = await harness.startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
    const servers = [],
      ids = [],
      workers = [],
      inputs = [];
    const pair = Promise.withResolvers();
    let agent,
      ui,
      front,
      summaryCount = 0;
    try {
      for (const name of ["planner", "inventory", "review"]) {
        const server = createServer(async (req, res) => {
          let text = "";
          for await (const part of req) text += part;
          res.setHeader("content-type", "application/json");
          if (name === "planner") {
            if (req.url.endsWith("/input")) inputs.push(text);
            res.end(JSON.stringify({ external_run_id: "planner", status: "running" }));
            return;
          }
          if (req.url !== "/v1/runs" || req.method !== "POST") return res.writeHead(404).end();
          const summary = text.includes("综合交付。");
          if (!summary) {
            workers.push({ name, text });
            if (workers.length === 2) pair.resolve();
            await pair.promise;
          } else {
            summaryCount++;
            front = text;
          }
          res.end(
            JSON.stringify({
              external_run_id: summary ? "summary" : name,
              status: "completed",
              result: { summary: summary ? "联合报告" : "材料-" + name },
            }),
          );
        });
        servers.push(server);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const response = await fetch(origin + "/v1/me/executors", {
          method: "POST",
          headers: { "content-type": "application/json", "x-regenic-personal-key": harness.PERSONAL_API_KEY },
          body: JSON.stringify({
            kind: "http",
            name,
            config: { base_url: "http://127.0.0.1:" + server.address().port },
          }),
        });
        assert.equal(response.status, 201);
        ids.push((await response.json()).id);
      }
      async function boot() {
        const kernel = createHttpKernel({ origin, personalKey: harness.PERSONAL_API_KEY });
        // Generic HTTP adapters do not advertise tools. This fixture drives MCP for the planner only.
        const catalog = kernel.listExecutors.bind(kernel);
        kernel.listExecutors = async () => (await catalog()).map((e) => ({ ...e, client_tools: e.id === ids[0] }));
        agent = new PersonalAgent({ dataDir: join(root, "agent"), kernel });
        await agent.start();
      }
      await boot();
      await agent.switchExecutor(ids[0]);
      await agent.postMessage("并行统计库存和审核记录，给出联合报告", "request-1");
      const snap = agent.snapshot();
      const runId = snap.sessions.find((s) => s.run_id).run_id;
      const { PersonalAgentContextAccessService } = require(join(api, "dist/personal-agent-context-access.service"));
      const token = app.get(PersonalAgentContextAccessService).runToken(runId);
      async function mcp(method, params) {
        const reply = await fetch(origin + "/v1/agent/context/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer " + token },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        });
        return (await reply.json()).result;
      }
      assert.ok((await mcp("tools/list")).tools.some((t) => t.name === "start_task_group"));
      const proposal = await mcp("tools/call", {
        name: "start_task_group",
        arguments: {
          goal: "联合报告",
          executor_id: ids[2],
          steps: [
            { instruction: "统计库存", executor_id: ids[1] },
            { instruction: "审核记录", executor_id: ids[2] },
          ],
        },
      });
      assert.ok(!proposal.isError, JSON.stringify(proposal));
      async function until(predicate) {
        for (let i = 0; i < 60; i++) {
          await sleep(80);
          await agent.poll();
          if (predicate()) return;
        }
        assert.fail(
          JSON.stringify({ groups: agent.snapshot().task_groups, workers: workers.length, inputs: inputs.length }),
        );
      }
      await until(() => agent.snapshot().task_groups.length === 1 && inputs.length > 0);
      const group = agent.snapshot().task_groups[0];
      assert.equal(group.phase, "awaiting_approval");
      assert.match(inputs[0], /awaiting_approval/);
      agent.close();
      await boot();
      assert.equal(workers.length, 0);
      assert.ok(agent.snapshot().task_groups[0].steps.every((s) => !s.task_id));
      ui = await startAgentServer({ agent, pageSecret: "local", pollMs: 60000 });
      const approve = () =>
        fetch(ui.url + "/api/task-groups/" + group.id + "/actions", {
          method: "POST",
          headers: { "x-regenic-page-secret": "local", "content-type": "application/json" },
          body: JSON.stringify({ action: "approve", expected_version: group.version, client_request_id: "ok" }),
        });
      for (const resp of await Promise.all([approve(), approve()])) assert.equal(resp.status, 202, await resp.text());
      await until(() => agent.snapshot().task_groups[0].phase === "delivered");
      assert.equal(workers.length, 2);
      assert.equal(summaryCount, 1);
      assert.match(front, /材料-inventory/);
      assert.match(front, /材料-review/);
      const messages = agent.snapshot().bubbles;
      assert.equal(messages.filter((b) => b.body === "联合报告").length, 1);
      assert.equal(
        messages.find((b) => b.body === "联合报告").conversation_id,
        messages.find((b) => b.client_id === "request-1").conversation_id,
      );
    } finally {
      pair.resolve();
      await ui?.close();
      agent?.close();
      await app.close();
      for (const server of servers) server.close();
    }
  },
);
