import type { AgentStore } from "./store";

export type MemoryStatus = "saved" | "candidate" | "ignored" | "conflict";
type Outcome = MemoryStatus | "logged" | "invalid";
const labels: Record<Outcome, string> = {
  saved: "已保存记忆",
  logged: "已写入今日记录",
  candidate: "仅列为候选，尚未生效",
  ignored: "本次未保存记忆",
  conflict: "存在冲突，未覆盖原记忆",
  invalid: "参数无效，未保存记忆",
};

export function memoryLabel(status: MemoryStatus, log: boolean): string {
  return labels[status === "saved" && log ? "logged" : status];
}

// Stored in the same transaction as call:<id>. No copied user text, and a
// replay resubmits the original receipt without recording another outcome.
export function recordMemoryResult(store: AgentStore, runId: string, status: MemoryStatus | "invalid", log: boolean): void {
  const run = store.run(runId);
  if (run?.role !== "front" || !run.bubble_id) return;
  const key = "memory_result:" + runId;
  const outcomes = new Set<Outcome>(JSON.parse(store.meta(key) ?? "[]"));
  outcomes.add(status === "saved" && log ? "logged" : status);
  store.setMeta(key, JSON.stringify([...outcomes]));
}

export function memoryResult(raw: string): string {
  const outcomes: Outcome[] = JSON.parse(raw);
  return (outcomes.length > 1 ? "多次操作分别返回：" : "") + outcomes.map(x => labels[x]).join("；");
}

// Only replace short acknowledgements. Never interpret generated text as a
// write command. Preserve other sentences, questions, code and quoted examples.
const direct = /^(?:我)?(?:已经?|正在|成功|未能?|没有|没能?|无法|不能|不会|会|将会)?(?:帮你|为你)?(?:记住|记下|记好|记入|存入记忆|保存|更新|写入|记录)(?:了)?(?:$|[：:]|(?:到|为)?(?:记忆|长期记忆|偏好|今日记录)$)/;
const personalField = /^(?:我)?(?:已经?|未能?|没有|没能?|无法|不能|不会|会|将会)(?:帮你|为你)?(?:记住|记下|保存|更新|记录)(?:了)?(?:你|您)的(?:工作)?(?:设备型号|笔记本型号|姓名|名字|称呼|时区|工作地点|办公地址|偏好|回答偏好|语言偏好)(?:$|[：:])/;
const indirect = /^(?:我)?(?:已经?|正在|未能?|没有|无法|会)(?:将|把).{1,60}(?:记入|记在|存入|保存到|写入|更新到).{0,12}(?:记忆|偏好|记录)/;
const pending = /^(?:我)?(?:已(?:提交|调用|发起).{0,12}记忆|(?:正(?:在)?|在|即将)(?:为你|帮你)?(?:保存|记下|更新记忆|写入记忆)|(?:正在|在)?等(?:待)?.{0,24}(?:返回|结果|确认|回执|写入完成)|下次回复会确认更新结果|(?:waiting for|awaiting) (?:the )?(?:memory|tool)\b)/i;
// "Saved" can also describe money or time. Require a memory-related
// object or a standalone confirmation rather than matching any suffix.
const english = /^(?:i(?:['’]ve| have| will|['’]ll| did not| couldn't| can't)? )?(?:(?:already|successfully|not) )?(?:remembered|remember|memorized|saved|stored|updated (?:my |your |the )?memory|noted)(?:$|:| (?:it|this|that|your (?:preferences?|name|timezone|device model))(?: (?:in|to) (?:my )?memory)?$)/i;

function acknowledgement(part: string, result: string): boolean {
  const plain = part.trim().replace(/\*\*/g, "").replace(/[。！!.；;]$/, "");
  if (plain.length > 120 || /[?？`]|文件|文档|草稿|代码|备份|(?:file|document|draft)\b/i.test(plain)) return false;
  if (pending.test(plain) && /记忆|(?:正(?:在)?|在|即将)(?:帮你|为你)?保存|回执|工具|确认更新结果|memory|tool/i.test(plain)) return true;
  // A confirmed save can already include useful detail such as the new value.
  if (result === labels.saved && /^(?:我)?已(?:经)?(?:记住|记下|记入|保存|更新)|^(?:i(?:['’]ve| have) )?(?:saved|stored|remembered)\b/i.test(plain)) return false;
  return direct.test(plain) || personalField.test(plain) || indirect.test(plain) || english.test(plain);
}

export function reconcileMemoryReply(body: string, result: string): string {
  if (!result || body.includes("```") || body.includes("~~~")) return body;
  // Some executors seal an interim acknowledgement as the entire answer.
  // Only consume a generic progress notice when it has no other subject.
  const progressOnly = /^(?:(?:我)?(?:正在|在)(?:核验|核实|检查|处理|确认|验证)(?:中)?[，,。！! ]*)?(?:请)?(?:稍等|稍候|稍等一下|稍等片刻)[。！!…]*$/;
  if (progressOnly.test(body.trim())) return result + "。";
  let replaced = false;
  // Keep trailing task content, even when it shares a line with a confirmation.
  const text = body.replace(/[^。！？!?；;，,\n]+?(?:[。！？!?；;，,]|\.(?=\s|$)|(?=\n|$))/g, part => {
    const comma = /[，,]$/.test(part);
    if (!acknowledgement(comma ? part.slice(0, -1) : part, result)) return part;
    if (replaced) return "";
    replaced = true;
    return (part.match(/^\s*/)?.[0] ?? "") + result + "。";
  });
  return replaced ? text.trim() : body;
}
