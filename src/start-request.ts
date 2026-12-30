import type { StartRunInput } from "./kernel";
import { parseRecentConversationContext } from "./protocol";

export function startRequestId(bubbleId: string, clientId: string | null): string {
  if (clientId?.startsWith("continue-")) return clientId;
  return `turn-${bubbleId}`;
}

export function serializeStartRequest(request: StartRunInput): string {
  return JSON.stringify(request);
}

export function parseStartRequest(raw: string): StartRunInput | null {
  let parsed: Partial<StartRunInput>;
  try {
    parsed = JSON.parse(raw) as Partial<StartRunInput>;
  } catch {
    return null;
  }
  if (!parsed.chainId || !parsed.executorId || !parsed.task || !parsed.clientRequestId) return null;
  const context = parseRecentConversationContext(parsed.context);
  if (context === null) return null;
  return {
    chainId: parsed.chainId,
    executorId: parsed.executorId,
    task: parsed.task,
    clientRequestId: parsed.clientRequestId,
    ...(context ? { context } : {}),
    ...(Array.isArray(parsed.clientTools) ? { clientTools: parsed.clientTools } : {}),
    ...(parsed.continue ? { continue: true } : {}),
    ...(parsed.workspace?.kind === "git-worktree" && parsed.workspace.repo && parsed.workspace.base && parsed.workspace.name
      ? { workspace: {
        kind: "git-worktree" as const,
        repo: parsed.workspace.repo,
        base: parsed.workspace.base,
        name: parsed.workspace.name,
      } }
      : {}),
    ...(parsed.origin?.session_id
      ? { origin: {
        session_id: parsed.origin.session_id,
        ...(parsed.origin.request_id ? { request_id: parsed.origin.request_id } : {}),
        ...(parsed.origin.schedule_ref ? { schedule_ref: parsed.origin.schedule_ref } : {}),
      } }
      : {}),
  };
}
