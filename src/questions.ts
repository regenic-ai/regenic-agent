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
  detail?: string;
  option_notes?: Record<string, string>;
  emphasized?: string;
  skip?: boolean;
}

export interface QuestionAnswer {
  id: string;
  selected: string[];
  custom?: string;
}

export interface QuestionPayload {
  source: "run" | "schedule" | "group";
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
  title?: string;
  detail?: string;
  presentation?: "choice" | "approval" | "plan_review";
}

export function questionItems(payload: {
  items?: ReadonlyArray<{
    id?: string;
    prompt?: string;
    options?: readonly string[];
    option_labels?: Record<string, string>;
    multi?: boolean;
    custom?: boolean;
    read_only?: boolean;
    detail?: string;
    option_notes?: Record<string, string>;
    emphasized?: string;
    skip?: boolean;
  }>;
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
        ...(typeof item.detail === "string" && item.detail.trim() ? { detail: item.detail.trim() } : {}),
        ...(item.option_notes && typeof item.option_notes === "object" ? { option_notes: item.option_notes } : {}),
        ...(typeof item.emphasized === "string" && options.includes(item.emphasized) ? { emphasized: item.emphasized } : {}),
        ...(item.skip === true ? { skip: true } : {}),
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

/** Returns the reasons a card should stay open. An empty list is safe to submit. */
export function validateAnswers(
  items: ReadonlyArray<{ id: string; options?: readonly string[]; multi?: boolean; custom?: boolean; read_only?: boolean; skip?: boolean }>,
  answers: ReadonlyArray<{ id: string; selected?: readonly string[]; custom?: string }>,
): string[] {
  const notes: string[] = [];
  for (const item of items) {
    if (!item.id || item.read_only) {
      notes.push("有一道题没有可提交的身份，不能提交其余回答");
      continue;
    }
    const answer = answers.find((entry) => entry.id === item.id);
    if (item.skip === true && (!answer || ((answer.selected ?? []).length === 0 && !String(answer.custom ?? "").trim()))) {
      continue;
    }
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
