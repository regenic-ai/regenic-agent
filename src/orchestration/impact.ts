/** Runs locally in the preview. Recommendations never authorize dispatch. */
export function goalImpact(
  before: string,
  after: string,
  steps: { instruction: string; state: string; label: string }[],
) {
  const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
  const a = normalize(before),
    b = normalize(after);
  let start = 0,
    end = 0;
  while (start < a.length && a[start] === b[start]) start++;
  while (
    end < Math.min(a.length, b.length) - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  const added = b.slice(start, b.length - end);
  const removed = a.slice(start, a.length - end);
  const change = (added + "。" + removed)
    .split(/[，,。；;\n]/)
    .filter(
      (part) =>
        !/(保持不变|不变|无需重做|沿用原结果|保持原样|不调整|不修改|unchanged)\s*$/i.test(
          part,
        ),
    )
    .join(" ");
  const scope =
    /全部步骤|所有步骤|统一改|所有批|两批均|共同范围|时间范围|统计周期|时区|共享资料|数据源|全局|每一步|每个步骤|all steps/i.test(
      change,
    );
  const texts = steps.map((s) => normalize(s.instruction));
  const labels = steps.map((s) => normalize(s.label));
  const hits = steps.map(() => "");
  const mark = (text: string) => {
    steps.forEach((s, i) => {
      const n = i + 1;
      if (
        new RegExp(
          "第\\s*[" +
            n +
            "一二三四".charAt(i) +
            "]\\s*步|步骤\\s*" +
            n +
            "(?!\\d)|\\[s" +
            n +
            "\\]|\\bstep\\s*" +
            n +
            "\\b",
        ).test(text)
      )
        hits[i] = "步骤编号";
      if (
        !hits[i] &&
        labels[i] &&
        labels.filter((v) => v === labels[i]).length === 1 &&
        text.includes(labels[i])
      )
        hits[i] = s.label;
    });
    const tokens = text.match(/[a-z][a-z0-9_-]*|[\u3400-\u9fff]+/g) || [];
    for (const token of tokens) {
      const words = /^[a-z]/.test(token)
        ? [token]
        : Array.from({ length: token.length - 1 }, (_, i) =>
            token.slice(i, i + 2),
          );
      for (const word of words) {
        if (
          word.length < 2 ||
          /^(仅用|返回|结果|输出|计算|要求|数据|禁止|工具|标记|成功|失败|汇总|报告|统计|分析|整理|一行|合计|格式)$/.test(
            word,
          )
        )
          continue;
        const index = texts.findIndex((t) => t.includes(word));
        if (
          index >= 0 &&
          !hits[index] &&
          texts.filter((t) => t.includes(word)).length === 1
        )
          hits[index] = word;
      }
    }
  };
  // A named replacement outweighs incidental overlap in formatting words.
  // "甲批不变，乙批改为…返回一行" must not match 甲批 via "回一".
  const subjects = change.split(/[，,。；;\n]/).flatMap((part) => {
    const m = part.match(/([^，,。；;\n]+?)(?:改为|替换为|改成|重写为)/);
    return m ? [m[1].trim()] : [];
  });
  const preserved = (
    added.match(/[^，,。；;\n]+(?:不变|无需重做|保持原样|不调整|不修改)/g) || []
  )
    .map((s) =>
      s
        .replace(/(?:保持不变|不变|无需重做|保持原样|不调整|不修改)$/, "")
        .trim(),
    )
    .filter((s) => s.length >= 2);
  mark(change);
  const anchored = steps.map((s, i) =>
    subjects.find(
      (v) =>
        v.length >= 2 &&
        texts[i].includes(v) &&
        texts.filter((t) => t.includes(v)).length === 1,
    ),
  );
  const keep = steps.map((s, i) =>
    preserved.some(
      (v) =>
        texts[i].includes(v) && texts.filter((t) => t.includes(v)).length === 1,
    ),
  );
  if (!scope)
    hits.forEach((_, i) => {
      if (anchored[i]) hits[i] = anchored[i]!;
      else if (keep[i]) hits[i] = "";
    });
  // Ignore a shared title or executor when the user explicitly scopes the change.
  const explicit = hits.map((hit) => hit === "步骤编号");
  if (
    !scope &&
    /仅改|只改|仅调整|只调整|只重做|仅重做/.test(change) &&
    explicit.some(Boolean)
  )
    hits.forEach((_, i) => {
      if (!explicit[i]) hits[i] = "";
    });
  // A change of just a number needs the subject of its containing clause.
  if (!hits.some(Boolean) && added && /^\s*[\d.%-]+\s*$/.test(added))
    mark(
      b
        .slice(0, start)
        .split(/[，,。；;\n]/)
        .pop()! + added,
    );
  const format =
    !scope &&
    !hits.some(Boolean) &&
    !removed.trim() &&
    /^[,。;\s]*(仅|只)?(最终|汇总|交付|综合)(答案|结果|报告|输出)?(仅|请|改为|使用|用|按|输出为|以|格式为|改用)*(表格|列表|分点|一行|markdown|json|三行|一段话)[。\s]*$/.test(
      added,
    );
  return steps.map((s, i) => {
    if (["failed", "stopped"].includes(s.state))
      return { redo: true, reason: "缺少可用结果", required: true };
    if (a === b) return { redo: false, reason: "目标未变", required: false };
    if (scope) return { redo: true, reason: "共享范围变化", required: false };
    if (format)
      return { redo: false, reason: "仅改变汇总格式", required: false };
    if (keep[i] && !hits[i])
      return { redo: false, reason: "明确保留", required: false };
    if (!hits.some(Boolean))
      return {
        redo: true,
        reason: "无法定位，建议复核全部步骤",
        required: false,
      };
    return {
      anchor: hits[i],
      redo: !!hits[i],
      reason: hits[i] ? "匹配「" + hits[i] + "」" : "未匹配本次变更",
      required: false,
    };
  });
}

// Propose a replacement only for an explicit, scoped rewrite. The displayed
// text is the actual instruction sent on confirmation. Partial edits remain
// editable and keep the existing subject and constraints.
export function replacementInstruction(
  before: string,
  after: string,
  instruction: string,
  anchor: string,
) {
  const previous = before.trim(),
    next = after.trim();
  if (!next.startsWith(previous) || !anchor) return;
  const delta = next.slice(previous.length).replace(/^[，。；,;\s]+/, "");
  const clauses = delta
    .split(/[。；;\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
  const clause = clauses.find(
    (c) =>
      c.toLowerCase().includes(anchor.toLowerCase()) &&
      /改为|替换为|改成|重写为/.test(c),
  );
  if (!clause) return;
  const start = clause.toLowerCase().indexOf(anchor.toLowerCase());
  const change = clause.slice(start);
  // A lone new value rarely specifies a whole task. Preserve the prior
  // assignment and ask for clarification rather than dropping its context.
  if (!/(输出|返回|只需|仅需|请计算|请核对|请写|请列|请用|请给出)/.test(change))
    return;
  const constraints = instruction
    .split(/[，,。；;\n]/)
    .filter((c) =>
      /禁用|不调用|不搜索|不读写|不使用|禁止|不得|不允许|不对外|仅使用|仅用|仅限|只读|不外发|不用工具|不要|严禁|不可/.test(
        c,
      ),
    )
    .map((c) => c.replace(/^(仅使?用合成数据)[：:].*$/, "$1").trim())
    .filter(Boolean);
  const candidate = [...new Set(constraints), change].join("。");
  if (candidate.length <= 2000) return candidate;
}
