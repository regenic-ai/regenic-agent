const assert = require("node:assert/strict");
const { describe, it } = require("node:test");
const { ExecutionRuntime } = require("../dist/execution-runtime");

describe("execution runtime", () => {
  it("keeps an interactive slot when background queries fill their budget", async () => {
    const runtime = new ExecutionRuntime();
    const hung = [];
    for (let i = 0; i < 8; i += 1) {
      hung.push(runtime.invoke(`getInput:${i}`, () => new Promise(() => undefined), "background"));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    let started = false;
    const start = runtime.invoke("start:ok", async () => {
      started = true;
      return "ok";
    }, "interactive");
    const result = await Promise.race([
      start,
      new Promise((_, reject) => setTimeout(() => reject(new Error("interactive start blocked")), 300)),
    ]);
    assert.equal(result, "ok");
    assert.equal(started, true);
    assert.equal(runtime.activeCount("background") <= 4, true);
  });

  it("keeps an interactive start available when reads fill their budget", async () => {
    const runtime = new ExecutionRuntime();
    for (let i = 0; i < 8; i += 1) {
      runtime.invoke(`getRun:${i}`, () => new Promise(() => undefined), "read");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    const result = await Promise.race([
      runtime.invoke("start:ok", async () => "ok", "interactive"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("interactive start blocked by reads")), 300)),
    ]);
    assert.equal(result, "ok");
  });
});
