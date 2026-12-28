const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { describe, it } = require("node:test");

const repo = process.env.REGENIC_REPO;
const harnessPath = repo ? join(repo, "apps/api/test/personal-api-harness.cjs") : "";
const harness = harnessPath && existsSync(harnessPath) ? require(harnessPath) : null;
const { createHttpKernel, KernelRequestError } = require("../dist/kernel");

describe("kernel start replay through HTTP", { skip: harness ? false : "set REGENIC_REPO to a kernel checkout" }, () => {
  it("replays an accepted start after the executor goes offline and rejects a changed payload", { timeout: 60_000 }, async () => {
    const root = await harness.createRoot();
    const started = [];
    const server = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        if (request.method === "POST" && request.url === "/v1/runs") {
          started.push(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({
            status: "running",
            external_run_id: `ext-${started.length}`,
          }));
          return;
        }
        response.statusCode = 404;
        response.end();
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { app, origin } = await harness.startPersonalApi(join(root, "authority.db"), join(root, "blobs"));
    const kernel = createHttpKernel({ origin, personalKey: harness.PERSONAL_API_KEY });
    try {
      const installed = await post(origin, "/v1/me/executors", {
        kind: "http",
        name: "Remote agent",
        config: { base_url: `http://127.0.0.1:${server.address().port}` },
      });
      assert.equal(installed.status, 201, JSON.stringify(installed.body));
      const executorId = installed.body.id;
      const context = {
        type: "assistant_context",
        memory: { revision: 7, facts: [{ key: "work.location", text: "我在杭州工作" }], preferences: [], rules: [] },
      };
      const first = await kernel.startRun({
        chainId: "front-http",
        executorId,
        task: "Say hello",
        context,
        clientRequestId: "req-http-1",
      });
      const removed = await fetch(`${origin}/v1/me/executors/${executorId}`, { method: "DELETE" });
      assert.equal(removed.status, 200, await removed.text());
      const replay = await kernel.startRun({
        chainId: "front-http",
        executorId,
        task: "Say hello",
        context,
        clientRequestId: "req-http-1",
      });
      assert.equal(replay.run_id, first.run_id);
      assert.equal(started.length, 1);
      assert.match(JSON.stringify(started[0]), /我在杭州工作/);
      await assert.rejects(
        () => kernel.startRun({
          chainId: "front-http", executorId, task: "Say hello", clientRequestId: "req-http-1",
          context: { ...context, memory: { ...context.memory, facts: [] } },
        }),
        error => error instanceof KernelRequestError && error.code === "request_conflict",
      );
      await assert.rejects(
        () => kernel.startRun({
          chainId: "front-http",
          executorId,
          task: "Say something else",
          context,
          clientRequestId: "req-http-1",
        }),
        (error) => error instanceof KernelRequestError && error.code === "request_conflict",
      );
      await assert.rejects(
        () => kernel.startRun({
          chainId: "front-http",
          executorId,
          task: "Next turn",
          clientRequestId: "req-http-2",
        }),
        (error) => error instanceof KernelRequestError && error.code === "executor_unavailable",
      );
    } finally {
      kernel.close?.();
      await app.close();
      server.close();
    }
  });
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
