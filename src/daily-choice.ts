import type { DailyOperation } from "./daily";

export interface DailyChoice {
  choice_id: string;
  origin_command_id: string;
  origin_bubble_id: string;
  chain_id: string;
  executor_id: string;
  task_executor_id?: string;
  time: string;
  topic: string;
  similar_id: string;
  kind: "similar" | "period";
  schedule?: string;
  enabled?: boolean;
  flow: DailyOperation["flow"];
  original_report_to?: DailyOperation["flow"]["config"]["report_to"] | null;
  card_id?: string;
}

export function dailyChoiceKey(choiceId: string): string {
  return `daily-choice-id:${choiceId}`;
}

export function dailyChoiceChainKey(chainId: string): string {
  return `daily-choice-chain:${chainId}`;
}

export function dailyChoiceLegacyKey(chainId: string): string {
  return `daily-choice:${chainId}`;
}

export function dailyChoiceCardKey(choiceId: string): string {
  return `daily-choice-card:${choiceId}`;
}

export function parseDailyChoice(raw: string | null): DailyChoice | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<DailyChoice> & { similarId?: string };
    const similarId = parsed.similar_id ?? parsed.similarId;
    if (!parsed.choice_id || !parsed.chain_id || !parsed.executor_id || !parsed.time || !parsed.topic || !similarId || !parsed.flow) {
      return null;
    }
    return {
      choice_id: parsed.choice_id,
      origin_command_id: parsed.origin_command_id ?? "",
      origin_bubble_id: parsed.origin_bubble_id ?? "",
      chain_id: parsed.chain_id,
      executor_id: parsed.executor_id,
      ...(parsed.task_executor_id ? { task_executor_id: parsed.task_executor_id } : {}),
      time: parsed.time,
      topic: parsed.topic,
      similar_id: similarId,
      kind: parsed.kind === "period" ? "period" : "similar",
      ...(parsed.schedule ? { schedule: parsed.schedule } : {}),
      ...(parsed.enabled === false ? { enabled: false } : parsed.enabled === true ? { enabled: true } : {}),
      flow: parsed.flow,
      ...("original_report_to" in parsed ? { original_report_to: parsed.original_report_to ?? null } : {}),
      ...(parsed.card_id ? { card_id: parsed.card_id } : {}),
    };
  } catch {
    return null;
  }
}

export function dailyChoiceOptions(kind: DailyChoice["kind"]): string[] {
  return kind === "period" ? ["保留原任务", "另建一条"] : ["保留原任务", "改投到这里", "另建一条"];
}
