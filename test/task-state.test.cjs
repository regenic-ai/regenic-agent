const test = require("node:test");
const assert = require("node:assert/strict");
const { nextTaskFace } = require("../dist/task-state");

test("an earlier round cannot finish the task's current run", () => {
  assert.equal(nextTaskFace({
    taskRunId: "run-2",
    runId: "run-1",
    taskStatus: "running",
    face: "visible",
    waiting: false,
  }), null);
  assert.deepEqual(nextTaskFace({
    taskRunId: "run-2",
    runId: "run-2",
    taskStatus: "running",
    face: "visible",
    waiting: false,
  }), { status: "done", status_line: "已完成" });
  assert.equal(nextTaskFace({
    taskRunId: "run-2",
    runId: "run-2",
    taskStatus: "running",
    face: "visible",
    waiting: true,
  }), null);
  assert.deepEqual(nextTaskFace({
    taskRunId: "run-2",
    runId: "run-2",
    taskStatus: "done",
    face: "missing",
    waiting: false,
  }), { status_line: "正在同步结果" });
  assert.deepEqual(nextTaskFace({
    taskRunId: "run-2",
    runId: "run-2",
    taskStatus: "done",
    face: "silent",
    waiting: false,
  }), { status: "done", status_line: "无新内容" });
});
