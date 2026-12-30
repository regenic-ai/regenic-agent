const { it } = require("node:test");
const assert = require("node:assert/strict");
const { classifyResult, canSummarize } = require("../dist/orchestration/policy");
it("requires a usable current result, including after late evidence or withdrawal", () => {
  const r = { status: "completed", applied: 1, result_kind: "empty" };
  assert.equal(classifyResult(r, false).state, "syncing");
  r.more_messages = JSON.stringify({ later: [], messages: [{ text: "late", entry: "m1" }] });
  assert.equal(classifyResult(r, false).text, "late");
  assert.equal(classifyResult(r, true).state, "waiting");
  r.more_messages = JSON.stringify({ later: [], messages: [] });
  assert.equal(classifyResult(r, false).state, "failed");
  assert.equal(canSummarize(["ready", "syncing"], true), false);
  assert.equal(canSummarize(["ready", "failed"], true), true);
  assert.equal(canSummarize(["failed"], true), false);
});
