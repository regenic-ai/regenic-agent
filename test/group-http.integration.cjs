const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { describe, it } = require("node:test");

const repo = process.env.REGENIC_REPO;
const harnessPath = repo ? join(repo, "apps/api/test/personal-api-harness.cjs") : "";
const harness = harnessPath && existsSync(harnessPath) ? require(harnessPath) : null;
const { PersonalAgent } = require("../dist/agent");
const { startAgentServer } = require("../dist/server");
const { createHttpKernel } = require("../dist/kernel");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe("task groups over both local HTTP boundaries", { skip: !harness }, () => {
  it(
    "passes two isolated executor results through a real Core into one delivered answer",
    { timeout: 40000 },
    async () => {
      const root = await harness.createRoot();
      const { app, origin } = await harness.startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
      const starts = [];
      const servers = [];
      const ids = [];
      let agent, ui;
      try {
        for (const label of ["Alpha", "Beta"]) {
          const server = createServer(async (req, res) => {
            let raw = "";
            for await (const chunk of req) raw += chunk;
            if (req.method !== "POST" || req.url !== "/v1/runs") return res.writeHead(404).end();
            const n = starts.push({ label, raw });
            const summary = n === 3 ? "combined-report" : label + "-result";
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ status: "completed", external_run_id: "ext-" + n, result: { summary } }));
          });
          servers.push(server);
          await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
          const installed = await post(origin, "/v1/me/executors", {
            kind: "http",
            name: label,
            config: { base_url: "http://127.0.0.1:" + server.address().port },
          });
          assert.equal(installed.status, 201);
          ids.push(installed.body.id);
        }
        let loseFirst = true;
        const boot = async () => {
          const kernel = createHttpKernel({ origin, personalKey: harness.PERSONAL_API_KEY });
          const start = kernel.startRun.bind(kernel);
          kernel.startRun = async (input) => {
            const accepted = await start(input);
            if (loseFirst) {
              loseFirst = false;
              throw new Error("simulate dropped Core receipt");
            }
            return accepted;
          };
          agent = new PersonalAgent({ dataDir: join(root, "group"), kernel });
          await agent.start();
        };
        await boot();
        ui = await startAgentServer({ agent, pageSecret: "local", pollMs: 60000 });
        const body = {
          goal: "joint report",
          client_request_id: "req",
          conversation_id: "c-group",
          executor_id: ids[0],
          steps: ids.map((executor_id, i) => ({ executor_id, instruction: "subtask " + i })),
        };
        const response = await fetch(ui.url + "/api/task-groups", {
          method: "POST",
          headers: { "x-regenic-page-secret": "local", "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        assert.equal(response.status, 201, await response.text());
        for (let i = 0; i < 100 && (loseFirst || !agent.snapshot().task_groups[0].steps.some((s) => s.run_id)); i++)
          await sleep(40);
        assert.equal(loseFirst, false);
        assert.equal(starts.length, 2);
        assert.equal(agent.snapshot().task_groups[0].steps.filter((s) => s.state === "checking").length, 1);
        await ui.close();
        ui = null;
        agent.close();
        await boot();
        for (let i = 0; i < 50; i++) {
          await sleep(100);
          await agent.poll();
          if (agent.snapshot().task_groups[0].phase === "delivered") break;
        }
        assert.equal(
          agent.snapshot().task_groups[0].phase,
          "delivered",
          JSON.stringify({ groups: agent.snapshot().task_groups, starts: starts.map((s) => s.label) }),
        );
        agent.close();
        await boot();
        assert.equal(starts.length, 3);
        assert.match(starts[2].raw, /Alpha-result/);
        assert.match(starts[2].raw, /Beta-result/);
        assert.deepEqual(
          agent
            .snapshot()
            .bubbles.filter((b) => b.conversation_id === "c-group")
            .map((b) => b.body),
          ["joint report", "combined-report"],
        );
      } finally {
        await ui?.close();
        agent?.close();
        await app.close();
        for (const server of servers) server.close();
      }
    },
  );
});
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
