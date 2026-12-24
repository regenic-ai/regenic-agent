import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { dailyRequest } from "./daily";
import {
  commandStateFromAttempt,
  isUnresolvedAttempt,
  successorRequestId,
  type AttemptRecord,
  type AttemptState,
} from "./command-attempt";

export type CommandState =
  | "queued"
  | "submitting"
  | "accepted"
  | "rejected"
  | "reconciling"
  | "cancelled";

export type CommandOperation = "start" | "continue" | "steer" | "daily" | "daily-try";

export interface CommandRecord {
  command_id: string;
  client_request_id: string;
  source_message_id: string;
  executor_id: string | null;
  chain_id: string | null;
  operation: CommandOperation;
  state: CommandState;
  payload: string | null;
  waiting_reason: string | null;
  attempt_count: number;
  next_check_at: string | null;
  run_id: string | null;
  seq: number | null;
  created_at: string;
}

export interface BubbleRecord {
  id: string;
  role: "user" | "agent" | "system";
  kind: "text" | "card" | "handover" | "memory" | "activity" | "source";
  body: string;
  client_id: string | null;
  schedule_ref?: string | null;
  task_id: string | null;
  turn_state: "pending" | "running" | "reconciling" | "held" | "done" | "cancelled";
  note: string | null;
  /** Why a queued message is waiting. UI uses this instead of the note text. */
  waiting_reason?: "executor_offline" | "next_turn" | "reconciling" | "sequence" | "apply_wait" | "checking" | null;
  client_request_id: string | null;
  steer_run_id: string | null;
  /** Exact front-turn start saved before the first send. */
  start_request: string | null;
  /** Executor chosen when the message entered the queue. */
  target_executor_id?: string | null;
  /** Chain chosen when the message entered the queue. */
  target_chain_id?: string | null;
  /** Send order assigned by the page. Null when the caller did not choose one. */
  seq: number | null;
  created_at: string;
  /** Conversation that shows this entry. Resolved on insert when the caller leaves it unset. */
  conversation_id?: string | null;
}

/** One topic the user keeps apart from the others. Its executor chain is derived from its messages. */
export interface ConversationRecord {
  id: string;
  /** Title the user typed. Null shows the first message instead. */
  title: string | null;
  created_at: string;
  updated_at: string;
  archived: number;
}

export const DEFAULT_CONVERSATION = "c-default";

export interface RunRecord {
  run_id: string;
  chain_id: string;
  role: "front" | "task";
  bubble_id: string | null;
  task_id: string | null;
  executor_id: string;
  status: string;
  applied: number;
  /** How many summary actions have been committed. `applied` stays 0 until all of them are. */
  apply_cursor: number;
  /** Version of the action parser used for this run's durable cursor. */
  parser_version: number;
  /** Whether the executor has reported an open or working turn. */
  activity_seen: number;
  /** Latest structured transcript face: working, awaiting_user, or ended. */
  activity_state: string | null;
  summary: string | null;
  /** Structured outcome from the kernel. Null when the kernel did not report one. */
  result_kind?: "message" | "quiet" | "empty" | "error" | "truncated" | null;
  /** Session the kernel attached to this run. Null when the run has no openable source. */
  source_thread_id: string | null;
  /**
   * `unresolved`: the kernel said output is not proven.
   * `released`: the user continued or left, so this run no longer blocks the next turn.
   */
  output_state: string | null;
  /** Serialized result projection and citations, committed with items_cursor. Legacy rows contain string arrays. */
  more_messages: string | null;
  /** Newest kernel time on an item of this run. Not proof of output. */
  last_item_at: string | null;
  items_cursor: number;
}

export interface TaskRecord {
  id: string;
  title: string;
  chain_id: string;
  origin_bubble_id: string | null;
  /** Parent command that created this task. */
  parent_command_id?: string | null;
  status: string;
  status_line: string | null;
  run_id: string | null;
  /** Exact kernel start saved before the first send, so a retry does not rebuild it. */
  start_request: string | null;
}

/** One trigger of a schedule. Saved before the assistant decides whether to show it. */
export interface DeliveryRecord {
  key: string;
  schedule_id: string;
  run_id: string;
  destination_id: string;
  app_id?: string | null;
  request_id?: string | null;
  message_id?: string | null;
  revision?: number | null;
  occurrence_id?: string | null;
  scope?: "occurrence" | "message" | null;
  body: string | null;
  disposition: "notify" | "quiet" | "cancelled" | "failed";
  result_kind?: "message" | "quiet" | "empty" | "error" | "truncated" | null;
  /** Feed order. Null on a row saved before the order was recorded. */
  feed_seq?: number | null;
  shown: number;
  created_at: string;
}

export interface CardRecord {
  id: string;
  bubble_id: string;
  type: "question" | "send" | "starter" | "source" | "schedule";
  status: string;
  run_id: string | null;
  question_id: string | null;
  client_request_id: string | null;
  payload: string;
}

export class AgentStore {
  private readonly db: DatabaseSync;
  private transactionDepth = 0;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS bubbles (
        id TEXT PRIMARY KEY,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        client_id TEXT,
        schedule_ref TEXT,
        task_id TEXT,
        turn_state TEXT NOT NULL,
        note TEXT,
        client_request_id TEXT,
        steer_run_id TEXT,
        start_request TEXT,
        target_executor_id TEXT,
        target_chain_id TEXT,
        waiting_reason TEXT,
        seq INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS bubbles_client
        ON bubbles (client_id) WHERE client_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS bubbles_pending
        ON bubbles (role, turn_state);
      CREATE TABLE IF NOT EXISTS commands (
        command_id TEXT PRIMARY KEY,
        client_request_id TEXT NOT NULL,
        source_message_id TEXT NOT NULL,
        executor_id TEXT,
        chain_id TEXT,
        operation TEXT NOT NULL,
        state TEXT NOT NULL,
        payload TEXT,
        waiting_reason TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_check_at TEXT,
        run_id TEXT,
        seq INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS commands_request
        ON commands (client_request_id);
      CREATE UNIQUE INDEX IF NOT EXISTS commands_source
        ON commands (source_message_id);
      CREATE INDEX IF NOT EXISTS commands_ready
        ON commands (state, executor_id, chain_id, seq);
      CREATE TABLE IF NOT EXISTS attempts (
        attempt_id TEXT PRIMARY KEY,
        command_id TEXT NOT NULL,
        predecessor_attempt_id TEXT,
        operation TEXT NOT NULL,
        executor_id TEXT,
        chain_id TEXT,
        target_run_id TEXT,
        returned_run_id TEXT,
        client_request_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        state TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        check_count INTEGER NOT NULL DEFAULT 0,
        next_check_at TEXT,
        waiting_reason TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS attempts_request
        ON attempts (client_request_id);
      CREATE UNIQUE INDEX IF NOT EXISTS attempts_unresolved
        ON attempts (command_id)
        WHERE state IN ('submitting', 'reconciling');
      CREATE INDEX IF NOT EXISTS attempts_due
        ON attempts (state, next_check_at);
      CREATE INDEX IF NOT EXISTS commands_state
        ON commands (state, operation);
      CREATE TABLE IF NOT EXISTS runs (
        run_id TEXT PRIMARY KEY,
        chain_id TEXT NOT NULL,
        role TEXT NOT NULL,
        bubble_id TEXT,
        task_id TEXT,
        executor_id TEXT NOT NULL,
        status TEXT NOT NULL,
        applied INTEGER NOT NULL,
        apply_cursor INTEGER NOT NULL DEFAULT 0,
        parser_version INTEGER NOT NULL DEFAULT 1,
        activity_seen INTEGER NOT NULL DEFAULT 0,
        activity_state TEXT,
        summary TEXT,
        source_thread_id TEXT,
        output_state TEXT,
        more_messages TEXT,
        last_item_at TEXT,
        items_cursor INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS runs_observe
        ON runs (applied, status);
      CREATE INDEX IF NOT EXISTS runs_front
        ON runs (role, status, chain_id);
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        chain_id TEXT NOT NULL,
        origin_bubble_id TEXT,
        parent_command_id TEXT,
        status TEXT NOT NULL,
        status_line TEXT,
        run_id TEXT,
        start_request TEXT
      );
      CREATE TABLE IF NOT EXISTS cards (
        id TEXT PRIMARY KEY,
        bubble_id TEXT NOT NULL,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        run_id TEXT,
        question_id TEXT,
        client_request_id TEXT,
        payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS deliveries (
        key TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        destination_id TEXT NOT NULL,
        app_id TEXT,
        request_id TEXT,
        message_id TEXT,
        revision INTEGER,
        occurrence_id TEXT,
        scope TEXT,
        body TEXT,
        disposition TEXT NOT NULL,
        shown INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.ensureColumn(
      "runs",
      "apply_cursor",
      "ALTER TABLE runs ADD COLUMN apply_cursor INTEGER NOT NULL DEFAULT 0",
    );
    this.ensureColumn(
      "runs",
      "parser_version",
      "ALTER TABLE runs ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 1",
    );
    this.ensureColumn(
      "runs",
      "activity_seen",
      "ALTER TABLE runs ADD COLUMN activity_seen INTEGER NOT NULL DEFAULT 0",
    );
    this.ensureColumn("runs", "source_thread_id", "ALTER TABLE runs ADD COLUMN source_thread_id TEXT");
    this.ensureColumn("runs", "output_state", "ALTER TABLE runs ADD COLUMN output_state TEXT");
    this.ensureColumn("runs", "activity_state", "ALTER TABLE runs ADD COLUMN activity_state TEXT");
    this.ensureColumn("runs", "more_messages", "ALTER TABLE runs ADD COLUMN more_messages TEXT");
    this.ensureColumn("runs", "last_item_at", "ALTER TABLE runs ADD COLUMN last_item_at TEXT");
    this.ensureColumn("runs", "result_kind", "ALTER TABLE runs ADD COLUMN result_kind TEXT");
    this.ensureColumn("tasks", "start_request", "ALTER TABLE tasks ADD COLUMN start_request TEXT");
    this.ensureColumn("tasks", "parent_command_id", "ALTER TABLE tasks ADD COLUMN parent_command_id TEXT");
    this.ensureColumn("bubbles", "start_request", "ALTER TABLE bubbles ADD COLUMN start_request TEXT");
    this.ensureColumn("bubbles", "schedule_ref", "ALTER TABLE bubbles ADD COLUMN schedule_ref TEXT");
    this.ensureColumn("bubbles", "target_executor_id", "ALTER TABLE bubbles ADD COLUMN target_executor_id TEXT");
    this.ensureColumn("bubbles", "target_chain_id", "ALTER TABLE bubbles ADD COLUMN target_chain_id TEXT");
    this.ensureColumn("bubbles", "seq", "ALTER TABLE bubbles ADD COLUMN seq INTEGER");
    this.ensureColumn("bubbles", "waiting_reason", "ALTER TABLE bubbles ADD COLUMN waiting_reason TEXT");
    this.ensureColumn("bubbles", "conversation_id", "ALTER TABLE bubbles ADD COLUMN conversation_id TEXT");
    this.adoptLegacyConversation();
    this.db.prepare(`UPDATE bubbles SET turn_state = 'cancelled' WHERE turn_state = 'done' AND note = '已取消'`).run();
    this.db.prepare(`UPDATE bubbles SET waiting_reason = 'executor_offline' WHERE turn_state = 'pending' AND note = '原来的执行器暂时不在，这条会等它回来' AND waiting_reason IS NULL`).run();
    this.ensureColumn("deliveries", "app_id", "ALTER TABLE deliveries ADD COLUMN app_id TEXT");
    this.ensureColumn("deliveries", "request_id", "ALTER TABLE deliveries ADD COLUMN request_id TEXT");
    this.ensureColumn("deliveries", "message_id", "ALTER TABLE deliveries ADD COLUMN message_id TEXT");
    this.ensureColumn("deliveries", "revision", "ALTER TABLE deliveries ADD COLUMN revision INTEGER");
    this.ensureColumn("deliveries", "occurrence_id", "ALTER TABLE deliveries ADD COLUMN occurrence_id TEXT");
    this.ensureColumn("deliveries", "scope", "ALTER TABLE deliveries ADD COLUMN scope TEXT");
    this.ensureColumn("deliveries", "result_kind", "ALTER TABLE deliveries ADD COLUMN result_kind TEXT");
    this.ensureColumn("deliveries", "feed_seq", "ALTER TABLE deliveries ADD COLUMN feed_seq INTEGER");
    this.backfillDeliveryOrder();
    this.backfillCommands();
    this.backfillAttempts();
    this.migrateDailyTryIdentity();
    this.recoverClaimedCommands();
    this.recoverClaimedAttempts();
  }

  /** Repair try-run records claimed as daily by the previous writer. Repeatable. */
  migrateDailyTryIdentity(): void {
    this.transaction(() => {
      for (const command of this.commands()) {
        const trySource = command.source_message_id.startsWith("try:");
        const originFromSource = trySource ? command.source_message_id.slice("try:".length) : "";
        let payload: { kind?: string; flowId?: string; commandId?: string; bubbleId?: string; origin_bubble_id?: string } | null = null;
        if (command.payload) {
          try {
            payload = JSON.parse(command.payload) as { kind?: string; flowId?: string; commandId?: string; bubbleId?: string; origin_bubble_id?: string };
          } catch {
            payload = null;
          }
        }
        const originId = payload?.origin_bubble_id
          || (payload?.bubbleId && !payload.bubbleId.startsWith("try:") ? payload.bubbleId : "")
          || originFromSource;
        const origin = originId ? this.bubble(originId) : null;
        const tryPayload = payload?.kind === "try";
        if (!trySource && !tryPayload && command.operation !== "daily-try") continue;
        const complete = trySource
          && tryPayload
          && Boolean(payload?.flowId)
          && Boolean(command.client_request_id)
          && Boolean(origin);
        if (complete) {
          if (command.operation !== "daily-try") {
            this.updateCommand(command.command_id, { operation: "daily-try", waiting_reason: command.waiting_reason === "verify" ? null : command.waiting_reason });
          }
          const repaired = {
            ...payload,
            bubbleId: originId,
            origin_bubble_id: originId,
          };
          this.updateCommand(command.command_id, { payload: JSON.stringify(repaired) });
          this.db.prepare(`UPDATE attempts SET operation = 'daily-try' WHERE command_id = ? AND operation != 'daily-try'`).run(command.command_id);
          for (const attempt of this.attempts().filter((row) => row.command_id === command.command_id)) {
            let attemptPayload: { kind?: string; bubbleId?: string; origin_bubble_id?: string } | null = null;
            try {
              attemptPayload = JSON.parse(attempt.payload) as { kind?: string; bubbleId?: string; origin_bubble_id?: string };
            } catch {
              attemptPayload = null;
            }
            if (!attemptPayload) continue;
            if (attemptPayload.bubbleId === originId && attemptPayload.origin_bubble_id === originId) continue;
            this.db.prepare(`UPDATE attempts SET payload = ? WHERE attempt_id = ?`).run(JSON.stringify({
              ...attemptPayload,
              bubbleId: originId,
              origin_bubble_id: originId,
            }), attempt.attempt_id);
          }
          if (command.state === "accepted" && origin && origin.turn_state !== "cancelled" && origin.turn_state !== "done") {
            this.setTurn(originId, "done");
          }
          continue;
        }
        if (command.state === "accepted" || command.state === "cancelled" || command.state === "rejected") continue;
        this.updateCommand(command.command_id, { waiting_reason: "verify" });
      }
    });
  }

  /** Rows saved before feed order existed keep their previous created_at, key order. */
  private backfillDeliveryOrder(): void {
    const missing = this.db.prepare(
      `SELECT key FROM deliveries WHERE feed_seq IS NULL ORDER BY created_at, key`,
    ).all() as Array<{ key: string }>;
    if (missing.length === 0) return;
    const current = this.db.prepare(`SELECT MAX(feed_seq) AS seq FROM deliveries`).get() as { seq: number | null };
    let next = current.seq ?? 0;
    const update = this.db.prepare(`UPDATE deliveries SET feed_seq = ? WHERE key = ?`);
    for (const row of missing) {
      next += 1;
      update.run(next, row.key);
    }
  }

  transaction(work: () => void): void {
    if (this.transactionDepth > 0) {
      this.transactionDepth += 1;
      try {
        work();
      } finally {
        this.transactionDepth -= 1;
      }
      return;
    }
    this.db.exec("BEGIN");
    this.transactionDepth = 1;
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Keep the error raised by the work itself.
      }
      throw error;
    } finally {
      this.transactionDepth = 0;
    }
  }

  private ensureColumn(table: string, column: string, statement: string): void {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!columns.some((item) => item.name === column)) this.db.exec(statement);
  }

  close(): void {
    this.db.close();
  }

  metaWithPrefix(prefix: string): Array<{ key: string; value: string }> {
    return this.db.prepare(`SELECT key, value FROM meta WHERE key LIKE ?`).all(prefix + "%") as Array<{ key: string; value: string }>;
  }

  meta(key: string): string | null {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  bubbleByClient(clientId: string): BubbleRecord | null {
    return this.one<BubbleRecord>(`SELECT * FROM bubbles WHERE client_id = ?`, clientId);
  }

  bubble(id: string): BubbleRecord | null {
    return this.one<BubbleRecord>(`SELECT * FROM bubbles WHERE id = ?`, id);
  }

  deleteBubble(id: string): void {
    this.db.prepare(`DELETE FROM bubbles WHERE id = ?`).run(id);
  }

  insertBubble(row: BubbleRecord): void {
    const conversationId = row.conversation_id?.trim() || this.conversationFor(row);
    this.ensureConversation(conversationId, row.created_at);
    this.db.prepare(`
      INSERT INTO bubbles (
        id, role, kind, body, client_id, schedule_ref, task_id, turn_state, note, client_request_id, steer_run_id,
        start_request, target_executor_id, target_chain_id, waiting_reason, seq, created_at, conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.role, row.kind, row.body, row.client_id, row.schedule_ref ?? null, row.task_id,
      row.turn_state, row.note, row.client_request_id, row.steer_run_id, row.start_request,
      row.target_executor_id ?? null, row.target_chain_id ?? null, row.waiting_reason ?? null,
      row.seq, row.created_at, conversationId,
    );
    row.conversation_id = conversationId;
    this.touchConversation(conversationId, row.created_at);
  }

  bubbles(): BubbleRecord[] {
    return this.db.prepare(`SELECT * FROM bubbles ORDER BY created_at, id`).all() as unknown as BubbleRecord[];
  }

  /** The conversation the page is showing. New user input and unlinked notices land here. */
  activeConversation(): string {
    return this.meta("active_conversation") || DEFAULT_CONVERSATION;
  }

  conversation(id: string): ConversationRecord | null {
    return this.one<ConversationRecord>(`SELECT * FROM conversations WHERE id = ?`, id);
  }

  conversations(): ConversationRecord[] {
    return this.db.prepare(`SELECT * FROM conversations ORDER BY updated_at DESC, id`).all() as unknown as ConversationRecord[];
  }

  ensureConversation(id: string, at: string): void {
    const stamp = conversationStamp(at);
    this.db.prepare(`
      INSERT INTO conversations (id, title, created_at, updated_at, archived) VALUES (?, NULL, ?, ?, 0)
      ON CONFLICT(id) DO NOTHING
    `).run(id, stamp, stamp);
  }

  updateConversation(id: string, patch: Partial<Pick<ConversationRecord, "title" | "archived">>): void {
    const current = this.conversation(id);
    if (!current) return;
    this.db.prepare(`UPDATE conversations SET title = ?, archived = ? WHERE id = ?`).run(
      patch.title === undefined ? current.title : patch.title,
      patch.archived ?? current.archived,
      id,
    );
  }

  private touchConversation(id: string, at: string): void {
    const stamp = conversationStamp(at);
    this.db.prepare(`UPDATE conversations SET updated_at = ?, archived = 0 WHERE id = ? AND updated_at < ?`).run(stamp, id, stamp);
  }

  /**
   * Place an entry by the links it already carries: its task, the run in its id,
   * the request or session its source fact copied, or the delivery it shows.
   * Anything without a link belongs to the conversation the user is in.
   */
  private conversationFor(row: BubbleRecord): string {
    const ofBubble = (id: string | null | undefined): string | null => {
      if (!id) return null;
      const found = this.one<{ conversation_id: string | null }>(`SELECT conversation_id FROM bubbles WHERE id = ?`, id);
      return found?.conversation_id ?? null;
    };
    const ofRun = (run: { bubble_id: string | null; task_id: string | null } | null): string | null => {
      if (!run) return null;
      return ofBubble(run.bubble_id) ?? (run.task_id ? ofBubble(this.task(run.task_id)?.origin_bubble_id) : null);
    };
    const ofThread = (threadId: string): string | null => {
      if (!threadId) return null;
      const runs = this.db.prepare(
        `SELECT bubble_id, task_id FROM runs WHERE source_thread_id = ? ORDER BY rowid DESC`,
      ).all(threadId) as Array<{ bubble_id: string | null; task_id: string | null }>;
      for (const run of runs) {
        const found = ofRun(run);
        if (found) return found;
      }
      return null;
    };
    if (row.task_id) {
      const found = ofBubble(this.task(row.task_id)?.origin_bubble_id);
      if (found) return found;
    }
    const run = this.one<{ bubble_id: string | null; task_id: string | null }>(
      `SELECT bubble_id, task_id FROM runs WHERE instr(?, 'b-' || run_id) = 1 OR instr(?, 'card-' || run_id) = 1 LIMIT 1`,
      row.id,
      row.id,
    );
    const byRun = ofRun(run);
    if (byRun) return byRun;
    const bound = this.meta(`fact_bind:${row.id}`);
    if (bound) {
      try {
        const parsed = JSON.parse(bound) as { threadId?: unknown; requestId?: unknown };
        const requestId = typeof parsed.requestId === "string" ? parsed.requestId : "";
        const request = requestId
          ? this.one<{ conversation_id: string | null }>(
            `SELECT conversation_id FROM bubbles WHERE id = ? OR client_request_id = ? LIMIT 1`,
            requestId,
            requestId,
          )
          : null;
        const found = request?.conversation_id ?? ofThread(typeof parsed.threadId === "string" ? parsed.threadId : "");
        if (found) return found;
      } catch {
        // An unreadable binding places nothing.
      }
    }
    const delivery = /^b-del-(?:card-)?(.+)$/.exec(row.id);
    if (delivery) {
      const saved = this.delivery(delivery[1]!);
      const found = saved ? ofBubble(saved.destination_id) ?? ofThread(saved.destination_id) : null;
      if (found) return found;
    }
    const origin = /^daily-(?:choice-ambiguous-|choice-|try-|fail-)?(.+)$/.exec(row.id);
    if (origin) {
      const found = ofBubble(origin[1]);
      if (found) return found;
    }
    return this.activeConversation();
  }

  /** Rows written before conversations existed stay together in the first one. */
  private adoptLegacyConversation(): void {
    const loose = this.one<{ count: number; first: string | null }>(
      `SELECT COUNT(*) AS count, MIN(created_at) AS first FROM bubbles WHERE conversation_id IS NULL`,
    );
    if (!loose || loose.count === 0) return;
    const at = loose.first ?? new Date().toISOString();
    this.ensureConversation(DEFAULT_CONVERSATION, at);
    this.db.prepare(`UPDATE bubbles SET conversation_id = ? WHERE conversation_id IS NULL`).run(DEFAULT_CONVERSATION);
    const last = this.one<{ last: string | null }>(`SELECT MAX(created_at) AS last FROM bubbles WHERE conversation_id = ?`, DEFAULT_CONVERSATION);
    if (last?.last) this.touchConversation(DEFAULT_CONVERSATION, last.last);
  }

  setTurn(id: string, turn: BubbleRecord["turn_state"]): void {
    const clear = turn === "running" || turn === "done" || turn === "cancelled";
    this.updateBubble(id, {
      turn_state: turn,
      ...(clear ? { note: null, waiting_reason: null } : {}),
    });
  }

  updateBubble(
    id: string,
    patch: Partial<Pick<BubbleRecord, "role" | "kind" | "body" | "task_id" | "turn_state" | "note" | "waiting_reason" | "client_request_id" | "steer_run_id" | "start_request" | "target_executor_id" | "target_chain_id" | "created_at">>,
  ): void {
    const current = this.one<BubbleRecord>(`SELECT * FROM bubbles WHERE id = ?`, id);
    if (!current) return;
    this.db.prepare(`
      UPDATE bubbles
      SET role = ?, kind = ?, body = ?, task_id = ?, turn_state = ?, note = ?, waiting_reason = ?, client_request_id = ?, steer_run_id = ?, start_request = ?, target_executor_id = ?, target_chain_id = ?, created_at = ?
      WHERE id = ?
    `).run(
      patch.role ?? current.role,
      patch.kind ?? current.kind,
      patch.body ?? current.body,
      patch.task_id === undefined ? current.task_id : patch.task_id,
      patch.turn_state ?? current.turn_state,
      patch.note === undefined ? current.note : patch.note,
      patch.waiting_reason === undefined ? current.waiting_reason ?? null : patch.waiting_reason,
      patch.client_request_id === undefined ? current.client_request_id : patch.client_request_id,
      patch.steer_run_id === undefined ? current.steer_run_id : patch.steer_run_id,
      patch.start_request === undefined ? current.start_request : patch.start_request,
      patch.target_executor_id === undefined ? current.target_executor_id ?? null : patch.target_executor_id,
      patch.target_chain_id === undefined ? current.target_chain_id ?? null : patch.target_chain_id,
      patch.created_at ?? current.created_at,
      id,
    );
    if (patch.waiting_reason !== undefined) {
      const command = this.commandByBubble(id);
      if (command && command.state !== "accepted" && command.state !== "rejected" && command.state !== "cancelled") {
        this.updateCommand(command.command_id, { waiting_reason: patch.waiting_reason });
      }
    }
  }

  /** The next user message that may run. A later sequence waits until every earlier one is stored. */
  nextPending(): BubbleRecord | null {
    return this.pendingPlan().next;
  }

  /** Pending user messages whose earlier sequence is already stored. */
  runnablePending(): BubbleRecord[] {
    return this.pendingPlan().runnable;
  }

  /** Messages whose earlier sequence has not arrived yet. */
  blockedPending(): BubbleRecord[] {
    return this.pendingPlan().waiting;
  }

  private pendingPlan(): { next: BubbleRecord | null; waiting: BubbleRecord[]; runnable: BubbleRecord[] } {
    const pending = this.db.prepare(
      `SELECT * FROM bubbles WHERE role = 'user' AND turn_state = 'pending'`,
    ).all() as unknown as BubbleRecord[];
    const seqs = (this.db.prepare(
      `SELECT seq FROM bubbles WHERE role = 'user' AND seq IS NOT NULL`,
    ).all() as Array<{ seq: number }>).map((row) => row.seq);
    let missing: number | null = null;
    if (seqs.length > 0) {
      const have = new Set(seqs);
      const max = Math.max(...seqs);
      for (let value = 1; value <= max; value += 1) {
        if (!have.has(value)) {
          missing = value;
          break;
        }
      }
    }
    const waiting = missing == null
      ? []
      : pending.filter((row) => row.seq != null && row.seq >= missing);
    const waitingIds = new Set(waiting.map((row) => row.id));
    const runnable = pending.filter((row) => !waitingIds.has(row.id));
    runnable.sort((left, right) => comparePending(left, right));
    return { next: runnable[0] ?? null, waiting, runnable };
  }

  insertRun(row: RunRecord): void {
    this.db.prepare(`
      INSERT INTO runs (
        run_id, chain_id, role, bubble_id, task_id, executor_id, status, applied, apply_cursor, parser_version, activity_seen, activity_state, summary, source_thread_id, output_state, more_messages, last_item_at, items_cursor
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.run_id, row.chain_id, row.role, row.bubble_id, row.task_id,
      row.executor_id, row.status, row.applied, row.apply_cursor, row.parser_version, row.activity_seen, row.activity_state, row.summary, row.source_thread_id, row.output_state, row.more_messages, row.last_item_at, row.items_cursor,
    );
  }

  runs(): RunRecord[] {
    return this.db.prepare(`SELECT * FROM runs`).all() as unknown as RunRecord[];
  }

  /** Runs that still need a status snapshot or an unfinished apply. */
  openRuns(): RunRecord[] {
    return this.db.prepare(`
      SELECT * FROM runs
      WHERE applied = 0 OR status NOT IN ('completed', 'failed', 'cancelled')
    `).all() as unknown as RunRecord[];
  }

  /** Front runs that can still accept a steer or hold the chain. */
  openFrontRuns(): RunRecord[] {
    return this.db.prepare(`
      SELECT * FROM runs
      WHERE role = 'front' AND status NOT IN ('completed', 'failed', 'cancelled')
    `).all() as unknown as RunRecord[];
  }

  run(runId: string): RunRecord | null {
    return this.one<RunRecord>(`SELECT * FROM runs WHERE run_id = ?`, runId);
  }

  runByBubble(bubbleId: string): RunRecord | null {
    return this.one<RunRecord>(`SELECT * FROM runs WHERE bubble_id = ?`, bubbleId);
  }

  updateRun(
    runId: string,
    patch: Partial<Pick<RunRecord, "status" | "applied" | "apply_cursor" | "activity_seen" | "activity_state" | "summary" | "result_kind" | "source_thread_id" | "output_state" | "more_messages" | "last_item_at" | "items_cursor">>,
  ): void {
    const current = this.one<RunRecord>(`SELECT * FROM runs WHERE run_id = ?`, runId);
    if (!current) return;
    const next = {
      status: patch.status ?? current.status,
      applied: patch.applied ?? current.applied,
      apply_cursor: patch.apply_cursor ?? current.apply_cursor,
      activity_seen: patch.activity_seen ?? current.activity_seen,
      activity_state: patch.activity_state === undefined ? current.activity_state : patch.activity_state,
      summary: patch.summary === undefined ? current.summary : patch.summary,
      result_kind: patch.result_kind === undefined ? current.result_kind ?? null : patch.result_kind,
      source_thread_id: patch.source_thread_id === undefined ? current.source_thread_id : patch.source_thread_id,
      output_state: patch.output_state === undefined ? current.output_state : patch.output_state,
      more_messages: patch.more_messages === undefined ? current.more_messages : patch.more_messages,
      last_item_at: patch.last_item_at === undefined ? current.last_item_at : patch.last_item_at,
      items_cursor: patch.items_cursor ?? current.items_cursor,
    };
    if (
      next.status === current.status
      && next.applied === current.applied
      && next.apply_cursor === current.apply_cursor
      && next.activity_seen === current.activity_seen
      && next.activity_state === current.activity_state
      && next.summary === current.summary
      && next.result_kind === (current.result_kind ?? null)
      && next.source_thread_id === current.source_thread_id
      && next.output_state === current.output_state
      && next.more_messages === current.more_messages
      && next.last_item_at === current.last_item_at
      && next.items_cursor === current.items_cursor
    ) return;
    this.db.prepare(`
      UPDATE runs SET status = ?, applied = ?, apply_cursor = ?, activity_seen = ?, activity_state = ?, summary = ?, result_kind = ?, source_thread_id = ?, output_state = ?, more_messages = ?, last_item_at = ?, items_cursor = ? WHERE run_id = ?
    `).run(
      next.status,
      next.applied,
      next.apply_cursor,
      next.activity_seen,
      next.activity_state,
      next.summary,
      next.result_kind,
      next.source_thread_id,
      next.output_state,
      next.more_messages,
      next.last_item_at,
      next.items_cursor,
      runId,
    );
  }

  insertTask(row: TaskRecord): void {
    this.db.prepare(`
      INSERT INTO tasks (
        id, title, chain_id, origin_bubble_id, parent_command_id, status, status_line, run_id, start_request
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.title, row.chain_id, row.origin_bubble_id, row.parent_command_id ?? null,
      row.status, row.status_line, row.run_id, row.start_request,
    );
  }

  task(id: string): TaskRecord | null {
    return this.one<TaskRecord>(`SELECT * FROM tasks WHERE id = ?`, id);
  }

  tasks(): TaskRecord[] {
    return this.db.prepare(`SELECT * FROM tasks ORDER BY id`).all() as unknown as TaskRecord[];
  }

  delivery(key: string): DeliveryRecord | null {
    return this.one<DeliveryRecord>(`SELECT * FROM deliveries WHERE key = ?`, key);
  }

  deliveries(): DeliveryRecord[] {
    return this.db.prepare(`SELECT * FROM deliveries ORDER BY feed_seq IS NULL, feed_seq, created_at, key`).all() as unknown as DeliveryRecord[];
  }

  updateDelivery(
    key: string,
    patch: Partial<Pick<DeliveryRecord, "body" | "disposition" | "shown" | "revision" | "message_id" | "result_kind">>,
  ): void {
    const current = this.delivery(key);
    if (!current) return;
    this.db.prepare(`
      UPDATE deliveries SET body = ?, disposition = ?, shown = ?, revision = ?, message_id = ?, result_kind = ? WHERE key = ?
    `).run(
      patch.body === undefined ? current.body : patch.body,
      patch.disposition ?? current.disposition,
      patch.shown === undefined ? current.shown : patch.shown,
      patch.revision === undefined ? current.revision ?? null : patch.revision,
      patch.message_id === undefined ? current.message_id ?? null : patch.message_id,
      patch.result_kind === undefined ? current.result_kind ?? null : patch.result_kind,
      key,
    );
  }

  insertDelivery(row: DeliveryRecord): void {
    this.db.prepare(`
      INSERT INTO deliveries (
        key, schedule_id, run_id, destination_id, app_id, request_id, message_id, revision,
        occurrence_id, scope, body, disposition, result_kind, feed_seq, shown, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.key, row.schedule_id, row.run_id, row.destination_id,
      row.app_id ?? null, row.request_id ?? null, row.message_id ?? null, row.revision ?? null,
      row.occurrence_id ?? null, row.scope ?? null,
      row.body, row.disposition, row.result_kind ?? null, row.feed_seq ?? null, row.shown, row.created_at,
    );
  }

  updateTask(
    id: string,
    patch: Partial<Pick<TaskRecord, "status" | "status_line" | "run_id" | "start_request">>,
  ): void {
    const current = this.one<TaskRecord>(`SELECT * FROM tasks WHERE id = ?`, id);
    if (!current) return;
    this.db.prepare(`
      UPDATE tasks SET status = ?, status_line = ?, run_id = ?, start_request = ? WHERE id = ?
    `).run(
      patch.status ?? current.status,
      patch.status_line === undefined ? current.status_line : patch.status_line,
      patch.run_id === undefined ? current.run_id : patch.run_id,
      patch.start_request === undefined ? current.start_request : patch.start_request,
      id,
    );
  }

  insertCard(row: CardRecord): void {
    this.db.prepare(`
      INSERT INTO cards (
        id, bubble_id, type, status, run_id, question_id, client_request_id, payload
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, row.bubble_id, row.type, row.status, row.run_id,
      row.question_id, row.client_request_id, row.payload,
    );
  }

  cards(): CardRecord[] {
    return this.db.prepare(`SELECT * FROM cards ORDER BY id`).all() as unknown as CardRecord[];
  }

  cardsForRun(runId: string): CardRecord[] {
    return this.db.prepare(`SELECT * FROM cards WHERE run_id = ? ORDER BY id`).all(runId) as unknown as CardRecord[];
  }

  card(id: string): CardRecord | null {
    return this.one<CardRecord>(`SELECT * FROM cards WHERE id = ?`, id);
  }

  deleteCard(id: string): void {
    this.db.prepare(`DELETE FROM cards WHERE id = ?`).run(id);
  }

  cardByQuestion(runId: string, questionId: string): CardRecord | null {
    return this.one<CardRecord>(
      `SELECT * FROM cards WHERE run_id = ? AND question_id = ?`,
      runId,
      questionId,
    );
  }

  updateCard(
    id: string,
    patch: Partial<Pick<CardRecord, "status" | "client_request_id" | "payload">>,
  ): void {
    const current = this.card(id);
    if (!current) return;
    this.db.prepare(`UPDATE cards SET status = ?, client_request_id = ?, payload = ? WHERE id = ?`).run(
      patch.status ?? current.status,
      patch.client_request_id === undefined ? current.client_request_id : patch.client_request_id,
      patch.payload ?? current.payload,
      id,
    );
  }

  command(commandId: string): CommandRecord | null {
    return this.one<CommandRecord>(`SELECT * FROM commands WHERE command_id = ?`, commandId);
  }

  commandByBubble(bubbleId: string): CommandRecord | null {
    return this.one<CommandRecord>(`SELECT * FROM commands WHERE source_message_id = ?`, bubbleId);
  }

  commandByRequest(clientRequestId: string): CommandRecord | null {
    return this.one<CommandRecord>(`SELECT * FROM commands WHERE client_request_id = ?`, clientRequestId);
  }

  commands(): CommandRecord[] {
    return this.db.prepare(`SELECT * FROM commands ORDER BY seq IS NULL, seq, created_at, command_id`).all() as unknown as CommandRecord[];
  }

  commandsInState(state: CommandState, operation?: CommandOperation): CommandRecord[] {
    if (operation) {
      return this.db.prepare(`
        SELECT * FROM commands
        WHERE state = ? AND operation = ?
        ORDER BY seq IS NULL, seq, created_at, command_id
      `).all(state, operation) as unknown as CommandRecord[];
    }
    return this.db.prepare(`
      SELECT * FROM commands
      WHERE state = ?
      ORDER BY seq IS NULL, seq, created_at, command_id
    `).all(state) as unknown as CommandRecord[];
  }

  insertCommand(row: CommandRecord): void {
    this.db.prepare(`
      INSERT INTO commands (
        command_id, client_request_id, source_message_id, executor_id, chain_id, operation, state,
        payload, waiting_reason, attempt_count, next_check_at, run_id, seq, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.command_id, row.client_request_id, row.source_message_id, row.executor_id, row.chain_id,
      row.operation, row.state, row.payload, row.waiting_reason, row.attempt_count, row.next_check_at,
      row.run_id, row.seq, row.created_at,
    );
  }

  updateCommand(
    commandId: string,
    patch: Partial<Pick<CommandRecord, "executor_id" | "chain_id" | "operation" | "state" | "payload" | "waiting_reason" | "attempt_count" | "next_check_at" | "run_id">>,
  ): void {
    const current = this.command(commandId);
    if (!current) return;
    this.db.prepare(`
      UPDATE commands
      SET executor_id = ?, chain_id = ?, operation = ?, state = ?, payload = ?, waiting_reason = ?, attempt_count = ?, next_check_at = ?, run_id = ?
      WHERE command_id = ?
    `).run(
      patch.executor_id === undefined ? current.executor_id : patch.executor_id,
      patch.chain_id === undefined ? current.chain_id : patch.chain_id,
      patch.operation ?? current.operation,
      patch.state ?? current.state,
      patch.payload === undefined ? current.payload : patch.payload,
      patch.waiting_reason === undefined ? current.waiting_reason : patch.waiting_reason,
      patch.attempt_count ?? current.attempt_count,
      patch.next_check_at === undefined ? current.next_check_at : patch.next_check_at,
      patch.run_id === undefined ? current.run_id : patch.run_id,
      commandId,
    );
  }

  attempts(): AttemptRecord[] {
    return this.db.prepare(`SELECT * FROM attempts ORDER BY created_at, attempt_id`).all() as unknown as AttemptRecord[];
  }

  attempt(attemptId: string): AttemptRecord | null {
    return this.one<AttemptRecord>(`SELECT * FROM attempts WHERE attempt_id = ?`, attemptId);
  }

  attemptsFor(commandId: string): AttemptRecord[] {
    return this.db.prepare(
      `SELECT * FROM attempts WHERE command_id = ? ORDER BY created_at, attempt_id`,
    ).all(commandId) as unknown as AttemptRecord[];
  }

  latestAttempt(commandId: string): AttemptRecord | null {
    return this.one<AttemptRecord>(
      `SELECT * FROM attempts WHERE command_id = ? ORDER BY created_at DESC, attempt_id DESC LIMIT 1`,
      commandId,
    );
  }

  unresolvedAttempt(commandId: string): AttemptRecord | null {
    return this.one<AttemptRecord>(
      `SELECT * FROM attempts WHERE command_id = ? AND state IN ('submitting', 'reconciling') LIMIT 1`,
      commandId,
    );
  }

  dueAttempts(nowIso: string): AttemptRecord[] {
    return this.db.prepare(`
      SELECT * FROM attempts
      WHERE state IN ('submitting', 'reconciling')
        AND (next_check_at IS NULL OR next_check_at <= ?)
      ORDER BY CASE WHEN next_check_at IS NULL THEN 0 ELSE 1 END, next_check_at, check_count, attempt_id
    `).all(nowIso) as unknown as AttemptRecord[];
  }

  insertAttempt(row: AttemptRecord): void {
    this.db.prepare(`
      INSERT INTO attempts (
        attempt_id, command_id, predecessor_attempt_id, operation, executor_id, chain_id,
        target_run_id, returned_run_id, client_request_id, payload, state, version,
        check_count, next_check_at, waiting_reason, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.attempt_id, row.command_id, row.predecessor_attempt_id, row.operation, row.executor_id, row.chain_id,
      row.target_run_id, row.returned_run_id, row.client_request_id, row.payload, row.state, row.version,
      row.check_count, row.next_check_at, row.waiting_reason, row.created_at,
    );
  }

  /** Commit a receipt only when this attempt is still the unresolved version that was checked. */
  commitAttempt(
    attemptId: string,
    version: number,
    patch: Partial<Pick<AttemptRecord, "state" | "returned_run_id" | "waiting_reason" | "next_check_at" | "check_count">>,
  ): boolean {
    const current = this.attempt(attemptId);
    if (!current || current.version !== version) return false;
    if (!isUnresolvedAttempt(current.state) && patch.state && patch.state !== current.state) return false;
    const nextState = patch.state ?? current.state;
    const result = this.db.prepare(`
      UPDATE attempts
      SET state = ?, returned_run_id = ?, waiting_reason = ?, next_check_at = ?, check_count = ?, version = version + 1
      WHERE attempt_id = ? AND version = ?
    `).run(
      nextState,
      patch.returned_run_id === undefined ? current.returned_run_id : patch.returned_run_id,
      patch.waiting_reason === undefined ? current.waiting_reason : patch.waiting_reason,
      patch.next_check_at === undefined ? current.next_check_at : patch.next_check_at,
      patch.check_count ?? current.check_count,
      attemptId,
      version,
    );
    return result.changes === 1;
  }

  /** Claim a queued command before any network call. */
  claimCommand(bubbleId: string, payload: string): boolean {
    return this.claimStartAttempt(bubbleId, payload, this.startClaimMeta(bubbleId, payload));
  }

  /** Freeze a queued message as input to one running turn before the network call. */
  claimSteerCommand(
    bubbleId: string,
    payload: string,
    runId: string,
    executorId: string,
    chainId: string,
  ): boolean {
    return this.claimSteerAttempt(bubbleId, payload, runId, executorId, chainId);
  }

  claimStartAttempt(
    bubbleId: string,
    payload: string,
    meta: { operation: CommandOperation; executorId: string | null; chainId: string | null; clientRequestId: string },
  ): boolean {
    this.backfillCommands();
    const command = this.commandByBubble(bubbleId);
    if (!command || command.state !== "queued") return false;
    if (this.unresolvedAttempt(command.command_id)) return false;
    const prior = this.latestAttempt(command.command_id);
    if (prior && prior.state !== "rejected") return false;
    const requestId = prior?.state === "rejected" && prior.operation === "steer"
      ? successorRequestId(bubbleId, this.attemptsFor(command.command_id).length)
      : prior?.state === "rejected"
        ? prior.client_request_id
        : meta.clientRequestId;
    const frozen = rewritePayloadRequestId(payload, requestId);
    try {
      this.insertAttempt({
        attempt_id: `att-${command.command_id}-${String(this.attemptsFor(command.command_id).length + 1).padStart(4, "0")}`,
        command_id: command.command_id,
        predecessor_attempt_id: prior?.attempt_id ?? null,
        operation: command.operation === "daily-try" ? "daily-try" : meta.operation,
        executor_id: meta.executorId,
        chain_id: meta.chainId,
        target_run_id: null,
        returned_run_id: null,
        client_request_id: requestId,
        payload: frozen,
        state: "submitting",
        version: 1,
        check_count: 0,
        next_check_at: null,
        waiting_reason: null,
        created_at: command.created_at,
      });
    } catch {
      return false;
    }
    const operation = command.operation === "daily-try" ? "daily-try" : meta.operation;
    const result = this.db.prepare(`
      UPDATE commands
      SET state = 'submitting', operation = ?, payload = ?, client_request_id = ?, executor_id = ?, chain_id = ?,
          run_id = NULL, attempt_count = attempt_count + 1, waiting_reason = NULL, next_check_at = NULL
      WHERE command_id = ? AND state = 'queued'
    `).run(operation, frozen, requestId, meta.executorId, meta.chainId, command.command_id);
    return result.changes === 1;
  }

  claimSteerAttempt(
    bubbleId: string,
    payload: string,
    runId: string,
    executorId: string,
    chainId: string,
  ): boolean {
    this.backfillCommands();
    const command = this.commandByBubble(bubbleId);
    if (!command || command.state !== "queued") return false;
    if (this.unresolvedAttempt(command.command_id)) return false;
    const prior = this.latestAttempt(command.command_id);
    if (prior && prior.state !== "rejected") return false;
    let requestId = command.client_request_id;
    try {
      const parsed = JSON.parse(payload) as { clientRequestId?: string };
      if (parsed.clientRequestId) requestId = parsed.clientRequestId;
    } catch {
      requestId = command.client_request_id;
    }
    if (prior?.state === "rejected") requestId = successorRequestId(bubbleId, this.attemptsFor(command.command_id).length);
    const frozen = rewritePayloadRequestId(payload, requestId);
    try {
      this.insertAttempt({
        attempt_id: `att-${command.command_id}-${String(this.attemptsFor(command.command_id).length + 1).padStart(4, "0")}`,
        command_id: command.command_id,
        predecessor_attempt_id: prior?.attempt_id ?? null,
        operation: "steer",
        executor_id: executorId,
        chain_id: chainId,
        target_run_id: runId,
        returned_run_id: null,
        client_request_id: requestId,
        payload: frozen,
        state: "submitting",
        version: 1,
        check_count: 0,
        next_check_at: null,
        waiting_reason: null,
        created_at: command.created_at,
      });
    } catch {
      return false;
    }
    const result = this.db.prepare(`
      UPDATE commands
      SET state = 'submitting', operation = 'steer', payload = ?, client_request_id = ?, run_id = ?,
          executor_id = ?, chain_id = ?, attempt_count = attempt_count + 1, waiting_reason = NULL, next_check_at = NULL
      WHERE command_id = ? AND state = 'queued'
    `).run(frozen, requestId, runId, executorId, chainId, command.command_id);
    return result.changes === 1;
  }

  private startClaimMeta(bubbleId: string, payload: string): {
    operation: CommandOperation;
    executorId: string | null;
    chainId: string | null;
    clientRequestId: string;
  } {
    const command = this.commandByBubble(bubbleId);
    let executorId = command?.executor_id ?? null;
    let chainId = command?.chain_id ?? null;
    let clientRequestId = command?.client_request_id ?? `turn-${bubbleId}`;
    let operation: CommandOperation = command?.operation === "continue" ? "continue" : "start";
    try {
      const parsed = JSON.parse(payload) as { executorId?: string; chainId?: string; clientRequestId?: string; continue?: boolean };
      executorId = parsed.executorId ?? executorId;
      chainId = parsed.chainId ?? chainId;
      clientRequestId = parsed.clientRequestId ?? clientRequestId;
      if (parsed.continue) operation = "continue";
    } catch {
      // Keep the command identity when the payload is not a start request.
    }
    return { operation, executorId, chainId, clientRequestId };
  }

  /** Cancel only while the command is still queued. */
  cancelCommand(bubbleId: string): boolean {
    const result = this.db.prepare(`
      UPDATE commands
      SET state = 'cancelled', waiting_reason = NULL
      WHERE source_message_id = ? AND state = 'queued'
    `).run(bubbleId);
    return result.changes === 1;
  }

  retryCommand(bubbleId: string): boolean {
    const result = this.db.prepare(`
      UPDATE commands
      SET state = 'queued', waiting_reason = NULL, next_check_at = NULL
      WHERE source_message_id = ? AND state = 'rejected' AND IFNULL(waiting_reason, '') != 'conflict'
    `).run(bubbleId);
    return result.changes === 1;
  }

  /** Import existing bubbles once. A second run leaves the first command identities. */
  backfillCommands(): void {
    const bubbles = this.bubbles().filter((row) => row.role === "user");
    for (const bubble of bubbles) {
      if (this.commandByBubble(bubble.id)) continue;
      const run = this.runByBubble(bubble.id);
      const saved = bubble.start_request;
      let requestId = bubble.client_request_id;
      if (!requestId && saved) {
        try {
          const parsed = JSON.parse(saved) as { clientRequestId?: string };
          requestId = parsed.clientRequestId ?? null;
        } catch {
          requestId = null;
        }
      }
      if (!requestId) requestId = bubble.client_id?.startsWith("continue-") ? bubble.client_id : `turn-${bubble.id}`;
      if (this.commandByRequest(requestId)) continue;
      const operation = bubble.client_id?.startsWith("continue-") || requestId.startsWith("continue-")
        ? "continue"
        : this.meta("schedule_tools_v1") === "1"
          ? "start"
          : dailyRequest(bubble.body)
            ? "daily"
            : "start";
      this.insertCommand({
        command_id: `cmd-${bubble.id}`,
        client_request_id: requestId,
        source_message_id: bubble.id,
        executor_id: bubble.target_executor_id ?? null,
        chain_id: bubble.target_chain_id ?? null,
        operation,
        state: commandStateFromBubble(bubble, Boolean(run)),
        payload: saved,
        waiting_reason: bubble.waiting_reason ?? null,
        attempt_count: saved ? 1 : 0,
        next_check_at: null,
        run_id: run?.run_id ?? null,
        seq: bubble.seq,
        created_at: bubble.created_at,
      });
      if (!bubble.client_request_id) {
        this.updateBubble(bubble.id, { client_request_id: requestId });
      }
    }
  }

  recoverClaimedCommands(ready: (command: CommandRecord) => boolean = () => true): void {
    const claimed = this.commands().filter((row) => row.state === "submitting" && ready(row));
    if (claimed.length === 0) return;
    this.transaction(() => {
      for (const command of claimed) {
        this.updateCommand(command.command_id, { state: "reconciling", waiting_reason: "reconciling" });
        const bubble = this.bubble(command.source_message_id);
        if (bubble && bubble.turn_state !== "cancelled") {
          this.updateBubble(bubble.id, { turn_state: "reconciling", waiting_reason: "reconciling" });
        }
      }
    });
  }

  /** An accepted start whose local run row is gone must be replayed from the frozen attempt. */
  reopenAcceptedStartsWithoutRun(): void {
    for (const attempt of this.attempts()) {
      if (attempt.state !== "accepted") continue;
      if (attempt.operation !== "start" && attempt.operation !== "continue") continue;
      const command = this.command(attempt.command_id);
      if (!command) continue;
      const bubble = this.bubble(command.source_message_id);
      if (!bubble?.start_request && !command.payload) continue;
      if (attempt.returned_run_id && this.run(attempt.returned_run_id)) continue;
      if (this.runByBubble(command.source_message_id)) continue;
      if (command.run_id && this.run(command.run_id)) continue;
      const task = this.task(command.source_message_id);
      if (task?.run_id && this.run(task.run_id)) continue;
      this.db.prepare(`
        UPDATE attempts
        SET state = 'reconciling', waiting_reason = 'reconciling', version = version + 1
        WHERE attempt_id = ?
      `).run(attempt.attempt_id);
      this.updateCommand(command.command_id, { state: "reconciling", waiting_reason: "reconciling" });
      if (bubble && bubble.turn_state !== "cancelled") {
        this.updateBubble(bubble.id, { turn_state: "reconciling", waiting_reason: "reconciling" });
      }
    }
  }

  recoverClaimedAttempts(ready: (attempt: AttemptRecord) => boolean = () => true): void {
    const claimed = this.attempts().filter((row) => row.state === "submitting" && ready(row));
    if (claimed.length === 0) return;
    this.transaction(() => {
      for (const attempt of claimed) {
        this.commitAttempt(attempt.attempt_id, attempt.version, {
          state: "reconciling",
          waiting_reason: "reconciling",
        });
      }
    });
  }

  /** Import command rows into attempts. A second run leaves the first attempt identities. */
  backfillAttempts(): void {
    for (const command of this.commands()) {
      if (this.latestAttempt(command.command_id)) continue;
      if (command.state === "queued" || command.state === "cancelled") continue;
      const run = command.run_id ? this.run(command.run_id) : this.runByBubble(command.source_message_id);
      const startBound = command.operation === "steer"
        && Boolean(run)
        && run!.bubble_id === command.source_message_id;
      const state: AttemptState = startBound
        ? "isolated"
        : command.state === "accepted" || command.state === "rejected"
          ? command.state
          : "reconciling";
      this.insertAttempt({
        attempt_id: `att-${command.command_id}-0001`,
        command_id: command.command_id,
        predecessor_attempt_id: null,
        operation: startBound ? "steer" : command.operation,
        executor_id: command.executor_id,
        chain_id: command.chain_id,
        target_run_id: command.operation === "steer" && !startBound ? command.run_id : null,
        returned_run_id: command.operation === "steer" && !startBound ? command.run_id : run?.run_id ?? command.run_id,
        client_request_id: command.client_request_id,
        payload: command.payload ?? "",
        state,
        version: 1,
        check_count: command.attempt_count,
        next_check_at: command.next_check_at,
        waiting_reason: startBound ? "checking" : command.waiting_reason,
        created_at: command.created_at,
      });
      if (startBound) {
        this.updateCommand(command.command_id, {
          state: "reconciling",
          waiting_reason: "checking",
        });
        const bubble = this.bubble(command.source_message_id);
        if (bubble && bubble.turn_state !== "cancelled" && bubble.turn_state !== "done") {
          this.updateBubble(bubble.id, {
            turn_state: "held",
            waiting_reason: "checking",
          });
        }
      } else if (command.state === "submitting") {
        this.updateCommand(command.command_id, { state: commandStateFromAttempt("reconciling") });
      }
    }
  }

  private one<T>(sql: string, ...params: Array<string | number | null>): T | null {
    return (this.db.prepare(sql).get(...params) as T | undefined) ?? null;
  }
}

/** Entry positions start with an ISO time, optionally followed by a sequence or an anchor suffix. */
function conversationStamp(at: string): string {
  const match = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z/.exec(at);
  return match ? match[0] : new Date().toISOString();
}

function commandStateFromBubble(bubble: BubbleRecord, hasRun: boolean): CommandState {
  if (bubble.turn_state === "cancelled") return "cancelled";
  if (hasRun) return "accepted";
  if (bubble.turn_state === "running" && bubble.start_request) return "reconciling";
  if (bubble.turn_state === "reconciling") return "reconciling";
  if (bubble.turn_state === "done" && bubble.start_request && !hasRun) return "rejected";
  if (bubble.turn_state === "done") return "accepted";
  return "queued";
}

function rewritePayloadRequestId(payload: string, requestId: string): string {
  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    parsed.clientRequestId = requestId;
    return JSON.stringify(parsed);
  } catch {
    return payload;
  }
}

function comparePending(left: BubbleRecord, right: BubbleRecord): number {
  if (left.seq != null && right.seq != null && left.seq !== right.seq) return left.seq - right.seq;
  if (left.seq != null && right.seq == null) return -1;
  if (left.seq == null && right.seq != null) return 1;
  if (left.created_at !== right.created_at) return left.created_at < right.created_at ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}
