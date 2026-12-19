export type TaskFace = "visible" | "silent" | "missing";

/**
 * The next task line for one sealed run.
 * Only the run stored on the task may change its lifecycle. An earlier round
 * can still add text, and a question that is still open keeps its own wait.
 */
export function nextTaskFace(input: {
  taskRunId: string | null;
  runId: string;
  taskStatus: string;
  face: TaskFace;
  waiting: boolean;
}): { status?: "done"; status_line: string } | null {
  if (input.taskRunId !== input.runId) return null;
  if (input.taskStatus === "stopped" || input.taskStatus === "stopping" || input.taskStatus === "failed") return null;
  if (input.waiting) return null;
  if (input.face === "visible") return { status: "done", status_line: "已完成" };
  if (input.face === "silent") return { status: "done", status_line: "无新内容" };
  if (input.taskStatus === "done") return { status_line: "正在同步结果" };
  return null;
}
