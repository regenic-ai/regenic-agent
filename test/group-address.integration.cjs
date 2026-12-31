const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { it } = require("node:test");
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
  "lists a real kernel address, delivers a confirmed plan there, and reads the same receipt",
  { skip: !harness, timeout: 45000 },
  async (t) => {
    const root = await harness.createRoot();
    const database = join(root, "authority.db");
    const blobRoot = join(root, "blobs");
    await harness.ingestActionable(database, blobRoot);
    const dsh = await harness.startDshWebStub();
    const { app, origin } = await harness.startPersonalApi(database, blobRoot, {
      REGENIC_CONNECTOR_PULL_MS: "1000",
    });
    const servers = [];
    const ids = [];
    let agent, ui;
    try {
      const listed = await fetch(origin + "/v1/me/addresses", {
        headers: { "x-regenic-personal-key": harness.PERSONAL_API_KEY },
      });
      if (listed.status === 404) {
        t.skip("kernel does not expose writable addresses");
        return;
      }
      const created = await fetch(origin + "/v1/me/connectors", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-regenic-personal-key": harness.PERSONAL_API_KEY,
        },
        body: JSON.stringify({
          connector_type: "dsh-session",
          config: { transport: "web", base_url: dsh.origin },
        }),
      });
      const createdBody = await created.json();
      assert.equal(created.status, 201, JSON.stringify(createdBody));
      await harness.waitUntil("dsh sess-a after install", async () => {
        const inbox = await (
          await fetch(origin + "/v1/me/inbox", {
            headers: { "x-regenic-personal-key": harness.PERSONAL_API_KEY },
          })
        ).json();
        return inbox.some((item) => item.event.external_id === "sess-a:1");
      });

      for (const name of ["planner", "inventory", "review"]) {
        const server = createServer(async (req, res) => {
          let text = "";
          for await (const part of req) text += part;
          res.setHeader("content-type", "application/json");
          if (name === "planner") {
            res.end(JSON.stringify({ external_run_id: "planner", status: "running" }));
            return;
          }
          if (req.url !== "/v1/runs" || req.method !== "POST") return res.writeHead(404).end();
          const summary = text.includes("综合交付。");
          res.end(
            JSON.stringify({
              external_run_id: summary ? "summary" : name,
              status: "completed",
              result: { summary: summary ? "联合报告已核对" : "材料-" + name },
            }),
          );
        });
        servers.push(server);
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const response = await fetch(origin + "/v1/me/executors", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-regenic-personal-key": harness.PERSONAL_API_KEY,
          },
          body: JSON.stringify({
            kind: "http",
            name,
            config: { base_url: "http://127.0.0.1:" + server.address().port },
          }),
        });
        assert.equal(response.status, 201);
        ids.push((await response.json()).id);
      }

      const kernel = createHttpKernel({ origin, personalKey: harness.PERSONAL_API_KEY });
      const catalog = kernel.listExecutors.bind(kernel);
      kernel.listExecutors = async () => (await catalog()).map((e) => ({ ...e, client_tools: e.id === ids[0] }));
      const directory = await kernel.listAddresses();
      const address = directory.find((row) => row.id === "dsh:sess-a");
      assert.ok(address, JSON.stringify(directory));
      assert.equal(address.label === address.id, false);
      assert.equal(directory.every((row) => row.label !== row.id), true);

      const probe = await kernel.sendAddressMessage({
        addressId: "dsh:sess-a",
        clientRequestId: "addr-probe",
        body: "目录探测",
      });
      assert.equal(probe.status, "accepted", JSON.stringify(probe));
      const probeReceipt = await kernel.getAddressReceipt("addr-probe");
      assert.equal(probeReceipt.status, "accepted", JSON.stringify(probeReceipt));
      assert.equal(dsh.prompts.length > 0, true);

      agent = new PersonalAgent({ dataDir: join(root, "agent"), kernel });
      await agent.start();
      await agent.switchExecutor(ids[0]);
      async function until(predicate) {
        for (let i = 0; i < 80; i++) {
          await sleep(80);
          await agent.poll();
          if (predicate()) return;
        }
        assert.fail(JSON.stringify({ groups: agent.snapshot().task_groups, prompts: dsh.prompts.length }));
      }
      await agent.postMessage("并行统计库存和审核记录，给出联合报告", "request-1");
      const runId = agent.snapshot().sessions.find((s) => s.run_id).run_id;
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
      await until(() => agent.snapshot().task_groups.length === 1);
      const group = agent.snapshot().task_groups[0];
      assert.equal(group.phase, "awaiting_approval");
      assert.ok(
        group.delivery_addresses.some((row) => row.id === "dsh:sess-a" && row.label && row.label !== row.id),
        JSON.stringify(group.delivery_addresses),
      );

      ui = await startAgentServer({ agent, pageSecret: "local", pollMs: 60000 });
      const approve = await fetch(ui.url + "/api/task-groups/" + group.id + "/actions", {
        method: "POST",
        headers: { "x-regenic-page-secret": "local", "content-type": "application/json" },
        body: JSON.stringify({
          action: "approve",
          expected_version: group.version,
          client_request_id: "ok",
          deliver_to: "thread:dsh:sess-a",
          open_delivery: true,
        }),
      });
      assert.equal(approve.status, 202, await approve.text());
      await until(() => agent.snapshot().task_groups[0].phase === "delivered");
      assert.equal(agent.snapshot().task_groups[0].deliver_to, "thread:dsh:sess-a");
      const delivered = dsh.prompts.some((prompt) => {
        const text = ((prompt.payload?.args?.request?.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join(""));
        return text.includes("联合报告已核对");
      });
      assert.equal(delivered, true, JSON.stringify(dsh.prompts.map((prompt) => prompt.payload?.args?.request)));
      const receipt = await kernel.getAddressReceipt("group-answer-" + group.id);
      assert.equal(receipt.status, "accepted", JSON.stringify(receipt));
      assert.equal(
        agent.snapshot().bubbles.some((bubble) => bubble.body === "联合报告已核对"),
        false,
      );
    } finally {
      await ui?.close();
      agent?.close();
      await app.close();
      await dsh.close();
      for (const server of servers) server.close();
    }
  },
);
