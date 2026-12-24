/** Shared question card. The page renders it; the app decides where the answer goes. */

export interface QuestionItem {
  id: string;
  prompt: string;
  options: string[];
  /** Display text for a submitted option id. The page still submits the option value. */
  option_labels?: Record<string, string>;
  multi: boolean;
  custom: boolean;
  /** Shown, not submitted. A missing or repeated host id stays on the card. */
  read_only?: boolean;
}

export interface QuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export interface QuestionPayload {
  source: "run" | "protocol" | "daily" | "schedule";
  proposal_id?: string;
  operation_id?: string;
  version?: number;
  choice_id?: string;
  task_id: string | null;
  chain_id: string | null;
  notice: string | null;
  thread_id?: string | null;
  items: QuestionItem[];
  answer?: QuestionAnswer[];
}

export function questionItems(payload: {
  items?: ReadonlyArray<{ id?: string; prompt?: string; options?: readonly string[]; option_labels?: Record<string, string>; multi?: boolean; custom?: boolean; read_only?: boolean }>;
  question?: string;
  prompt?: string;
  options?: readonly string[];
}): QuestionItem[] {
  const supplied = payload.items ?? [];
  if (supplied.length > 0) {
    return supplied.flatMap((item) => {
      const id = typeof item.id === "string" ? item.id : "";
      const prompt = item.prompt ?? "";
      if (!id && !prompt) return [];
      const options = [...(item.options ?? [])].filter((option) => option.length > 0);
      const readOnly = item.read_only === true || !id;
      const labels = item.option_labels && typeof item.option_labels === "object" ? item.option_labels : undefined;
      return [{
        id,
        prompt,
        options,
        ...(labels ? { option_labels: labels } : {}),
        multi: item.multi === true,
        custom: item.custom === true || options.length === 0,
        ...(readOnly ? { read_only: true } : {}),
      }];
    });
  }
  const options = (payload.options ?? []).filter((option) => option.length > 0);
  return [{
    id: "choice",
    prompt: payload.question || payload.prompt || "",
    options,
    multi: false,
    custom: options.length === 0,
  }];
}

/** Text protocol: options are a single choice. No options means a free-text answer. */
export function protocolQuestion(prompt: string, options: readonly string[]): QuestionItem {
  const choices = options.map((option) => option.trim()).filter((option) => option.length > 0);
  return {
    id: "choice",
    prompt,
    options: choices,
    multi: false,
    custom: choices.length === 0,
  };
}

export function protocolFollowUp(items: readonly QuestionItem[], answers: readonly QuestionAnswer[]): string {
  const body = items.map((item) => {
    const answer = answers.find((entry) => entry.id === item.id);
    const parts = [...(answer?.selected ?? [])];
    const custom = answer?.custom?.trim();
    if (custom) parts.push(custom);
    return `${item.prompt}\n答案：${parts.join("、") || "（空）"}`;
  }).join("\n\n");
  return `用户回答了这个问题：\n${body}\n请按文字协议继续这项任务。`;
}

/** Returns the reasons a card should stay open. An empty list is safe to submit. */
export function validateAnswers(
  items: ReadonlyArray<{ id: string; options?: readonly string[]; multi?: boolean; custom?: boolean; read_only?: boolean }>,
  answers: ReadonlyArray<{ id: string; selected?: readonly string[]; custom?: string }>,
): string[] {
  const notes: string[] = [];
  for (const item of items) {
    if (!item.id || item.read_only) {
      notes.push("有一道题没有可提交的身份，不能提交其余回答");
      continue;
    }
    const answer = answers.find((entry) => entry.id === item.id);
    const selected = answer && answer.selected ? answer.selected : [];
    const custom = answer && answer.custom ? String(answer.custom).trim() : "";
    const options = item.options ? item.options : [];
    const multi = item.multi === true;
    const allowsCustom = item.custom === true || options.length === 0;
    if (custom.length > 8000) {
      notes.push("回答太长");
      continue;
    }
    if (options.length === 0) {
      if (!custom) notes.push("请填写回答");
      continue;
    }
    if (!multi && selected.length > 1) {
      notes.push("只能选一个");
      continue;
    }
    if (selected.some((label) => !options.includes(label)) && !(allowsCustom && custom)) {
      notes.push("请按给出的选项回答");
      continue;
    }
    if (selected.length === 0 && !(allowsCustom && custom)) {
      notes.push(multi ? "请至少选一个" : "请选择一个");
    }
  }
  return notes;
}
