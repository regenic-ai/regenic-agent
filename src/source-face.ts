import { displayReply, parseAgentText } from "./protocol";

/** One fired reminder that an executor replayed into its own session. */
export interface ScheduledPrompt {
  at: string | null;
  title: string;
  count: number;
}

const REMINDER_BATCH = "[SCHEDULE REMINDER BATCH]";
const TITLE_LIMIT = 60;

/**
 * DSH writes a fired reminder into its session as a user turn: a marker line,
 * then `reminders_json:` with the occurrences. Anything else is not one.
 */
export function scheduledPrompt(text: string): ScheduledPrompt | null {
  const trimmed = text.replace(/\r\n/g, "\n").trim();
  if (!trimmed.startsWith(REMINDER_BATCH)) return null;
  const match = /^reminders_json:[ \t]*(\[[\s\S]*\])\s*$/m.exec(trimmed);
  let items: unknown[] = [];
  if (match) {
    try {
      const parsed: unknown = JSON.parse(match[1]!);
      if (Array.isArray(parsed)) items = parsed;
    } catch {
      items = [];
    }
  }
  const first = items.find((item): item is Record<string, unknown> => !!item && typeof item === "object") ?? {};
  const prompt = typeof first.reminder_prompt === "string" ? first.reminder_prompt : "";
  const line = prompt.split("\n").map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  const sentence = line.split(/(?<=[。！？!?])/)[0]!
    .replace(/[。！？!?]$/, "")
    .replace(/\s*(?:（[^（）]*）|\([^()]*\))\s*$/, "")
    .trim();
  const title = sentence.length > TITLE_LIMIT ? `${sentence.slice(0, TITLE_LIMIT)}…` : sentence;
  const at = typeof first.occurrence_at === "string" && Number.isFinite(Date.parse(first.occurrence_at))
    ? first.occurrence_at
    : null;
  return { at, title: title || "定时任务", count: Math.max(items.length, 1) };
}

/**
 * The readable part of an assistant line from a source session. The raw text is kept apart.
 * `record` is set when the raw text carries more than SAY, so the page offers it.
 */
export function sourceReply(text: string): { text: string; record: boolean } | null {
  const shown = displayReply(text);
  if (!shown.detail || !shown.body) return null;
  const record = parseAgentText(shown.detail).some((action) => action.type !== "say");
  return { text: shown.body, record };
}
