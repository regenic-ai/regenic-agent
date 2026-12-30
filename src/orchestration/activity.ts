import { mailOptions, type Mail } from "./mailbox";

const LINE = 80;
const DECISION = 160;

export interface ActivityItem {
  kind: Mail["kind"];
  body: string;
  at: string;
  step_key: string | null;
}

/** Short, timed lines for the run card. Mail bodies stay intact for the coordinator. */
export function activityStream(mail: Mail[], limit = 20): { items: ActivityItem[]; omitted: number } {
  const omitted = Math.max(0, mail.length - limit);
  return {
    omitted,
    items: mail.slice(-limit).map((item) => ({
      kind: item.kind,
      body: activityLine(item),
      at: item.created_at,
      step_key: item.step_key,
    })),
  };
}

export function activityLine(mail: Mail): string {
  const step = stepNumber(mail.step_key);
  if (mail.kind === "result") return label(step, "汇报") + excerpt(mail.body, LINE);
  if (mail.kind === "failure") return label(step, "未完成") + excerpt(mail.body, LINE);
  if (mail.kind === "question") {
    const options = mailOptions(mail);
    return label(step, "提问") + excerpt(mail.body, LINE) + (options.length ? " 选项：" + excerpt(options.join(" / "), LINE) : "");
  }
  if (mail.kind === "answer") {
    if (mail.body.startsWith("用户决定：")) return excerpt(mail.body, DECISION);
    return label(step, "已回答") + excerpt(mail.body, LINE);
  }
  if (mail.body.startsWith("协调者") || mail.body.startsWith("步骤 ")) return excerpt(mail.body, DECISION);
  if (step) return label(step, "进展") + excerpt(mail.body, LINE);
  return excerpt(mail.body, DECISION);
}

function label(step: number | null, verb: string): string {
  return (step ? "步骤 " + step + " " : "") + verb + "：";
}

function stepNumber(key: string | null): number | null {
  if (!key || key === "__summary") return null;
  const n = Number(key.replace(/^step/, ""));
  return Number.isInteger(n) && n > 0 ? n : null;
}

function excerpt(body: string, max: number): string {
  const line = body.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : line.slice(0, max) + "…";
}
