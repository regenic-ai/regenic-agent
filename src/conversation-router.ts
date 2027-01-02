import { selectExecutor, type ExecutorChoice } from "./capabilities";

/** Conversation day rolls at 4am in the user's time zone. */
export function chainDay(now: Date, timeZone: string): string {
  const shifted = new Date(now.getTime() - 4 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(shifted);
}

export function openFrontChain(createId: () => string, now: Date, timeZone: string): { chainId: string; day: string } {
  return { chainId: `front-${createId()}`, day: chainDay(now, timeZone) };
}

/**
 * Keep the saved executor when it can still chat.
 * A missing saved executor falls back to another interactive one and must open a new chain.
 */
export function adoptExecutor(
  catalog: readonly ExecutorChoice[],
  savedId?: string,
): { executor: ExecutorChoice; switched: boolean } | null {
  const saved = savedId ? selectExecutor(catalog, savedId) : null;
  if (saved) return { executor: saved, switched: false };
  // A source represents an existing conversation selection. Keep it parked
  // if pool discovery fails instead of silently opening a chain elsewhere.
  if (savedId?.startsWith("agent-source:")) return null;
  const fallback = selectExecutor(catalog);
  if (!fallback) return null;
  return { executor: fallback, switched: Boolean(savedId && savedId !== fallback.id) };
}
