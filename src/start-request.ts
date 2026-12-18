import type { StartRunInput } from "./kernel";
import { parseRecentConversationContext } from "./protocol";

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
    ...(parsed.continue ? { continue: true } : {}),
  };
}
