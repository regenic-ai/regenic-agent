import { randomUUID } from "node:crypto";
import { usesFlow } from "./flow";
import type { Inbox, MessageLog } from "./message-log";
import type { GroupStore } from "./store";

export interface Gate {
  id: string;
  group_id: string;
  kind: string;
  step_key: string | null;
  question: string;
  options_json: string;
  proposal_json: string | null;
  state: string;
  resolution: string | null;
  resolver: string | null;
}

interface GatePayload {
  gate: true;
  gate_kind: string;
  step_key: string | null;
  options: string[];
  proposal: unknown;
  resolution: string | null;
  resolver: string | null;
}

/** Decision gates. New groups store them as questions to the user. */
export class GateBook {
  constructor(
    private readonly db: GroupStore,
    private readonly log: MessageLog,
    private readonly inbox: Inbox,
    private readonly stamp: () => string,
    private readonly meta: (key: string) => string | null,
  ) {}

  open(groupId: string): Gate | undefined {
    if (!usesFlow(this.meta, groupId))
      return this.db.all<Gate>("SELECT * FROM group_gates WHERE group_id=? AND state='open'", groupId)[0];
    return this.log.list(groupId).map(project).find((gate) => gate?.state === "open");
  }

  get(groupId: string, id: string): Gate | undefined {
    if (!usesFlow(this.meta, groupId))
      return this.db.all<Gate>("SELECT * FROM group_gates WHERE group_id=? AND id=?", groupId, id)[0];
    const gate = project(this.log.get(id));
    return gate?.group_id === groupId ? gate : undefined;
  }

  insert(groupId: string, kind: string, stepKey: string | null, question: string, options: string[], proposal: unknown): void {
    if (this.open(groupId)) throw new Error("已有待用户决定的问题");
    if (!usesFlow(this.meta, groupId)) {
      this.db.write(
        "INSERT INTO group_gates(id,group_id,kind,step_key,question,options_json,proposal_json,state,created_at) VALUES(?,?,?,?,?,?,?,'open',?)",
        randomUUID(), groupId, kind, stepKey, question, JSON.stringify(options), proposal ? JSON.stringify(proposal) : null, this.stamp(),
      );
      return;
    }
    const id = randomUUID();
    const payload: GatePayload = {
      gate: true,
      gate_kind: kind,
      step_key: stepKey,
      options,
      proposal: proposal ?? null,
      resolution: null,
      resolver: null,
    };
    this.inbox.accept({
      id,
      flowId: groupId,
      from: "coordinator",
      to: "user",
      kind: "question",
      body: question,
      payload,
      state: "open",
      dedupe: "gate:" + id,
    });
  }

  /** First resolution wins. Repeating the same choice succeeds. */
  resolve(gate: Gate, resolution: string): void {
    if (!usesFlow(this.meta, gate.group_id)) {
      this.db.write(
        "UPDATE group_gates SET state='resolved',resolution=?,resolver='user',resolved_at=? WHERE id=?",
        resolution, this.stamp(), gate.id,
      );
      return;
    }
    const row = this.log.get(gate.id);
    if (!row) return;
    const payload = JSON.parse(row.payload_json || "{}") as GatePayload;
    this.log.revise(gate.id, {
      state: "resolved",
      payload: { ...payload, resolution, resolver: "user" },
    });
  }
}

function project(row: { id: string; flow_id: string; body: string; payload_json: string | null; state: string } | undefined): Gate | undefined {
  if (!row?.payload_json) return undefined;
  const payload = JSON.parse(row.payload_json) as GatePayload;
  if (!payload.gate) return undefined;
  return {
    id: row.id,
    group_id: row.flow_id,
    kind: payload.gate_kind,
    step_key: payload.step_key,
    question: row.body,
    options_json: JSON.stringify(payload.options ?? []),
    proposal_json: payload.proposal ? JSON.stringify(payload.proposal) : null,
    state: row.state,
    resolution: payload.resolution,
    resolver: payload.resolver,
  };
}
