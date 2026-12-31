import { randomUUID } from "node:crypto";
import { usesFlow } from "./flow";
import type { Inbox, MessageLog } from "./message-log";
import type { GroupStore } from "./store";

export type MailKind = "result" | "failure" | "question" | "progress" | "answer";

export interface Mail {
  id: string;
  group_id: string;
  kind: MailKind;
  task_id: string | null;
  step_key: string | null;
  call_id: string | null;
  body: string;
  state: "open" | "answered" | "closed";
  answer: string | null;
  options_json: string | null;
  created_at: string;
}

interface MailPayload {
  mail: true;
  mail_kind: MailKind;
  task_id: string | null;
  step_key: string | null;
  call_id: string | null;
  options: string[] | null;
  answer: string | null;
}

/** Choices a worker offered with its question. */
export function mailOptions(mail: Mail): string[] {
  return mail.options_json ? (JSON.parse(mail.options_json) as string[]) : [];
}

/**
 * Durable record of what workers reported. New groups write the message log
 * and project the old mail shape. Groups created before the log keep group_mail.
 */
export class Mailbox {
  constructor(
    private readonly db: GroupStore,
    private readonly stamp: () => string,
    private readonly log: MessageLog,
    private readonly inbox: Inbox,
    private readonly meta: (key: string) => string | null,
  ) {}

  /** Returns false when the same event was already recorded. */
  post(mail: {
    groupId: string;
    kind: MailKind;
    taskId?: string | null;
    stepKey?: string | null;
    callId?: string | null;
    body: string;
    options?: string[];
    dedupe: string;
    state?: Mail["state"];
  }): boolean {
    if (!usesFlow(this.meta, mail.groupId)) return this.postLegacy(mail);
    const step = mail.stepKey ? "step:" + mail.stepKey : "coordinator";
    const from = mail.kind === "answer" ? "user" : mail.stepKey ? step : "coordinator";
    const to = mail.kind === "question" ? "coordinator" : mail.kind === "answer" && mail.stepKey ? step : "coordinator";
    const kind = mail.kind === "failure" ? "result" : mail.kind;
    return this.inbox.accept({
      flowId: mail.groupId,
      from,
      to,
      kind,
      body: mail.body,
      payload: {
        mail: true,
        mail_kind: mail.kind,
        task_id: mail.taskId ?? null,
        step_key: mail.stepKey ?? null,
        call_id: mail.callId ?? null,
        options: mail.options?.length ? mail.options : null,
        answer: null,
      } satisfies MailPayload,
      state: mail.state ?? "closed",
      dedupe: mail.dedupe,
    });
  }

  openQuestion(taskId: string): Mail | undefined {
    const legacy = this.db.all<Mail>(
      "SELECT * FROM group_mail WHERE task_id=? AND kind='question' AND state='open' ORDER BY created_at LIMIT 1",
      taskId,
    )[0];
    if (legacy) return legacy;
    return this.flowMail().find((mail) => mail.task_id === taskId && mail.kind === "question" && mail.state === "open");
  }

  question(groupId: string, id: string): Mail | undefined {
    if (!usesFlow(this.meta, groupId))
      return this.db.all<Mail>("SELECT * FROM group_mail WHERE group_id=? AND id=? AND kind='question'", groupId, id)[0];
    const mail = project(this.log.get(id));
    return mail?.group_id === groupId && mail.kind === "question" ? mail : undefined;
  }

  answer(id: string, answer: string): void {
    const row = this.log.get(id);
    if (row) {
      if (row.state !== "open") return;
      const payload = JSON.parse(row.payload_json || "{}") as MailPayload;
      this.log.revise(id, { state: "answered", payload: { ...payload, answer } });
      return;
    }
    this.db.write("UPDATE group_mail SET state='answered',answer=? WHERE id=? AND state='open'", answer, id);
  }

  /** A question whose attempt is no longer current can never be delivered. */
  closeQuestions(taskId: string): void {
    this.db.write("UPDATE group_mail SET state='closed' WHERE task_id=? AND kind='question' AND state='open'", taskId);
    for (const mail of this.flowMail())
      if (mail.task_id === taskId && mail.kind === "question" && mail.state === "open") this.log.revise(mail.id, { state: "closed" });
  }

  /** The worker call was settled, so its question can no longer be answered. */
  settleCall(callId: string): void {
    this.db.write("UPDATE group_mail SET state='closed' WHERE call_id=? AND kind='question' AND state IN ('open','answered')", callId);
    for (const mail of this.flowMail())
      if (mail.call_id === callId && mail.kind === "question" && (mail.state === "open" || mail.state === "answered"))
        this.log.revise(mail.id, { state: "closed" });
  }

  answered(): Mail[] {
    return [
      ...this.db.all<Mail>("SELECT * FROM group_mail WHERE kind='question' AND state='answered'"),
      ...this.flowMail().filter((mail) => mail.kind === "question" && mail.state === "answered"),
    ];
  }

  list(groupId: string): Mail[] {
    if (!usesFlow(this.meta, groupId))
      return this.db.all<Mail>("SELECT * FROM group_mail WHERE group_id=? ORDER BY created_at, rowid", groupId);
    return this.log.list(groupId).flatMap((row) => {
      const mail = project(row);
      return mail ? [mail] : [];
    });
  }

  private postLegacy(mail: {
    groupId: string;
    kind: MailKind;
    taskId?: string | null;
    stepKey?: string | null;
    callId?: string | null;
    body: string;
    options?: string[];
    dedupe: string;
    state?: Mail["state"];
  }): boolean {
    if (this.db.all("SELECT 1 FROM group_mail WHERE group_id=? AND dedupe_key=?", mail.groupId, mail.dedupe).length)
      return false;
    this.db.write(
      `INSERT INTO group_mail(id,group_id,kind,task_id,step_key,call_id,body,options_json,state,dedupe_key,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      randomUUID(),
      mail.groupId,
      mail.kind,
      mail.taskId ?? null,
      mail.stepKey ?? null,
      mail.callId ?? null,
      mail.body,
      mail.options?.length ? JSON.stringify(mail.options) : null,
      mail.state ?? "closed",
      mail.dedupe,
      this.stamp(),
    );
    return true;
  }

  private flowMail(): Mail[] {
    return this.db.all<{ id: string }>("SELECT id FROM task_groups").flatMap((group) =>
      usesFlow(this.meta, group.id) ? this.list(group.id) : [],
    );
  }
}

function project(row: { id: string; flow_id: string; body: string; payload_json: string | null; state: string; created_at: string } | undefined): Mail | undefined {
  if (!row?.payload_json) return undefined;
  const payload = JSON.parse(row.payload_json) as MailPayload;
  if (!payload.mail) return undefined;
  return {
    id: row.id,
    group_id: row.flow_id,
    kind: payload.mail_kind,
    task_id: payload.task_id,
    step_key: payload.step_key,
    call_id: payload.call_id,
    body: row.body,
    state: row.state as Mail["state"],
    answer: payload.answer,
    options_json: payload.options?.length ? JSON.stringify(payload.options) : null,
    created_at: row.created_at,
  };
}
