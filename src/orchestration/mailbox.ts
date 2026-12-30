import { randomUUID } from "node:crypto";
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

/** Choices a worker offered with its question. */
export function mailOptions(mail: Mail): string[] {
  return mail.options_json ? (JSON.parse(mail.options_json) as string[]) : [];
}

/**
 * Durable record of what workers reported. P1 writes it and shows open
 * questions; the coordinator in P2 reads unhandled mail in priority order.
 */
export class Mailbox {
  constructor(
    private readonly db: GroupStore,
    private readonly stamp: () => string,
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

  openQuestion(taskId: string): Mail | undefined {
    return this.db.all<Mail>(
      "SELECT * FROM group_mail WHERE task_id=? AND kind='question' AND state='open' ORDER BY created_at LIMIT 1",
      taskId,
    )[0];
  }

  question(groupId: string, id: string): Mail | undefined {
    return this.db.all<Mail>("SELECT * FROM group_mail WHERE group_id=? AND id=? AND kind='question'", groupId, id)[0];
  }

  answer(id: string, answer: string): void {
    this.db.write("UPDATE group_mail SET state='answered',answer=? WHERE id=? AND state='open'", answer, id);
  }

  /** A question whose attempt is no longer current can never be delivered. */
  closeQuestions(taskId: string): void {
    this.db.write("UPDATE group_mail SET state='closed' WHERE task_id=? AND kind='question' AND state='open'", taskId);
  }

  list(groupId: string): Mail[] {
    return this.db.all<Mail>("SELECT * FROM group_mail WHERE group_id=? ORDER BY created_at, rowid", groupId);
  }
}
