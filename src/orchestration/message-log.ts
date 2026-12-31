import { randomUUID } from "node:crypto";
import { nextOutbound, type Actor, type Address, type FlowKind } from "./flow";
import type { GroupStore } from "./store";

export interface FlowMessage {
  id: string;
  flow_id: string;
  sender: string;
  recipient: string;
  kind: FlowKind;
  body: string;
  payload_json: string | null;
  in_reply_to: string | null;
  evidence_json: string | null;
  revision: number;
  state: string;
  dedupe_key: string;
  created_at: string;
  updated_at: string;
}

export interface AcceptInput {
  flowId: string;
  from: Actor | string;
  to: Address | string;
  kind: FlowKind;
  body: string;
  payload?: unknown;
  inReplyTo?: string | null;
  evidence?: string[];
  state: string;
  dedupe: string;
  id?: string;
}

/**
 * The only writer of flow_messages. Accepting the same dedupe key twice
 * returns the original row and does not insert another.
 */
export class MessageLog {
  constructor(
    private readonly db: GroupStore,
    private readonly stamp: () => string,
  ) {}

  /** Returns false when this dedupe key was already recorded. */
  accept(input: AcceptInput): boolean {
    if (this.db.all("SELECT 1 FROM flow_messages WHERE flow_id=? AND dedupe_key=?", input.flowId, input.dedupe).length)
      return false;
    const at = this.stamp();
    this.db.write(
      `INSERT INTO flow_messages(id,flow_id,sender,recipient,kind,body,payload_json,in_reply_to,evidence_json,revision,state,dedupe_key,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,1,?,?,?,?)`,
      input.id ?? randomUUID(),
      input.flowId,
      input.from,
      input.to,
      input.kind,
      input.body,
      input.payload === undefined ? null : JSON.stringify(input.payload),
      input.inReplyTo ?? null,
      input.evidence?.length ? JSON.stringify(input.evidence) : null,
      input.state,
      input.dedupe,
      at,
      at,
    );
    return true;
  }

  get(id: string): FlowMessage | undefined {
    return this.db.all<FlowMessage>("SELECT * FROM flow_messages WHERE id=?", id)[0];
  }

  list(flowId: string): FlowMessage[] {
    return this.db.all<FlowMessage>("SELECT * FROM flow_messages WHERE flow_id=? ORDER BY created_at, rowid", flowId);
  }

  /** Bumps revision. Outbound rows may only move along the state machine. */
  revise(id: string, patch: { state?: string; body?: string; payload?: unknown }): void {
    const row = this.get(id);
    if (!row) return;
    const state = patch.state ?? row.state;
    if (row.kind === "outbound") nextOutbound(row.state, state as Parameters<typeof nextOutbound>[1]);
    this.db.write(
      "UPDATE flow_messages SET state=?, body=?, payload_json=?, revision=revision+1, updated_at=? WHERE id=?",
      state,
      patch.body ?? row.body,
      patch.payload === undefined ? row.payload_json : JSON.stringify(patch.payload),
      this.stamp(),
      id,
    );
  }
}

/** Idempotent inbox. Callers record first, then act on a newly accepted message. */
export class Inbox {
  constructor(private readonly log: MessageLog) {}

  accept(input: AcceptInput): boolean {
    return this.log.accept(input);
  }
}
