import { activityFactLabel, resultEvidenceIds, resultItemSummary, type RunItemView, type ThreadActivityFact, type ThreadSourceMessage } from "./kernel";
import { activityFactId, linkedMessageId, projectEntry, sourceMessageId, type EntryProjection } from "./projection";
import { displayReply, parseAgentText, silentProtocol } from "./protocol";
import { parseStartRequest } from "./start-request";
import type { AgentStore, BubbleRecord, RunRecord } from "./store";

interface Reply {
  text: string;
  entry: string | null;
  /**
   * Comparable revision. Absent on older rows, which means 0.
   * The core result body currently stores summary and evidence ids.
   * A higher revision is used only when the item itself carries one.
   * Arrival order is not a version.
   */
  revision?: number;
  /** Parts of one cited version share this id, so a newer version can replace all of them. */
  version?: string;
}

interface ResultPlan {
  primary: string | null;
  primaryText?: string;
  primaryRevision?: number;
  later: Reply[];
  /** Result items are the message list. A terminal summary is not one of them. */
  messages?: Reply[];
  /** Highest revision applied to a cited message, including one with no visible text. */
  versions?: Array<{ entry: string; revision: number }>;
}

function validReplies(value: unknown): value is Reply[] {
  return Array.isArray(value) && value.every((reply: Reply) =>
    typeof reply?.text === "string"
    && (reply.entry === null || typeof reply.entry === "string")
    && (reply.revision === undefined || typeof reply.revision === "number")
    && (reply.version === undefined || typeof reply.version === "string")
  );
}

function readPlan(raw: string | null): ResultPlan {
  if (raw) {
    try {
      const saved = JSON.parse(raw);
      // Versions before per-message citations stored only an array of strings.
      if (Array.isArray(saved)) {
        return { primary: null, later: saved.filter(text => typeof text === "string").map(text => ({ text, entry: null })) };
      }
      if (validReplies(saved?.later)) {
        const plan: ResultPlan = {
          primary: typeof saved.primary === "string" || saved.primary === null ? saved.primary : null,
          later: saved.later,
        };
        if (typeof saved.primaryText === "string") plan.primaryText = saved.primaryText;
        if (typeof saved.primaryRevision === "number") plan.primaryRevision = saved.primaryRevision;
        if (validReplies(saved.messages)) plan.messages = saved.messages;
        if (Array.isArray(saved.versions)) {
          plan.versions = saved.versions.flatMap((item: { entry?: unknown; revision?: unknown }) => {
            if (typeof item?.entry !== "string" || typeof item.revision !== "number") return [];
            return [{ entry: item.entry, revision: item.revision }];
          });
        }
        return plan;
      }
    } catch {
      // Ignore malformed legacy state.
    }
  }
  return { primary: null, later: [] };
}

function sayParts(text: string): string[] {
  return parseAgentText(text).flatMap((action) => action.type === "say" ? [action.text] : []);
}

/**
 * The folded record stays with the paragraph that came from it.
 * A multi-part answer keeps that record on its first paragraph.
 */
function keptProtocolNote(body: string, raw: string | null | undefined): string | null {
  if (!raw) return null;
  const shown = displayReply(raw);
  if (!shown.detail) return null;
  if (shown.body === body) return shown.detail;
  const first = parseAgentText(raw).find((action) => action.type === "say");
  return first && first.text === body ? shown.detail : null;
}

/** A confirmed protocol message with no visible SAY and no execution receipt. */
function pendingOperation(text: string): boolean {
  const actions = parseAgentText(text);
  if (actions.some((action) => action.type === "say" && action.text.trim())) return false;
  return actions.some((action) =>
    action.type === "ask" || action.type === "send" || action.type === "task" || action.type === "remember");
}

function resultRevision(item: RunItemView): number {
  const value = item.body.revision;
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function belongsTo(reply: Reply, entry: string): boolean {
  return reply.version === entry || reply.entry === entry;
}

function seenRevision(existing: readonly Reply[], versions: ReadonlyMap<string, number>, entry: string): number {
  let current = versions.get(entry) ?? -1;
  for (const reply of existing) {
    if (belongsTo(reply, entry)) current = Math.max(current, reply.revision ?? 0);
  }
  return current;
}

/**
 * One cited version replaces every paragraph of that message.
 * A higher revision with no visible text withdraws the message and stays
 * remembered, so an older copy cannot return. Arrival order is not a version.
 */
function applyVersion(
  existing: Reply[],
  versions: Map<string, number>,
  entry: string | null,
  revision: number,
  parts: string[],
): { list: Reply[]; changed: boolean } {
  if (!entry) {
    if (parts.length === 0) return { list: existing, changed: false };
    let merged: Reply[] | null = null;
    for (const text of parts) {
      if (existing.some((reply) => reply.entry === null && reply.version === undefined && reply.text === text)) continue;
      (merged ??= existing.map((reply) => ({ ...reply }))).push({ text, entry: null, revision });
    }
    return { list: merged ?? existing, changed: merged !== null };
  }
  if (seenRevision(existing, versions, entry) >= revision) return { list: existing, changed: false };
  versions.set(entry, revision);
  let index = -1;
  const kept = existing.filter((reply, position) => {
    if (!belongsTo(reply, entry)) return true;
    if (index < 0) index = position;
    return false;
  });
  const fresh = parts.map((text, part) => ({
    text,
    entry: part === 0 ? entry : null,
    revision,
    version: entry,
  }));
  kept.splice(index < 0 ? kept.length : index, 0, ...fresh);
  return { list: kept, changed: true };
}

function legacyReplies(plan: ResultPlan): Reply[] {
  const list: Reply[] = [];
  if (plan.primaryText) {
    list.push({
      text: plan.primaryText,
      entry: plan.primary,
      revision: plan.primaryRevision ?? 0,
      ...(plan.primary ? { version: plan.primary } : {}),
    });
  }
  list.push(...plan.later);
  return list;
}

/** Persist each summary's own identity alongside the page cursor, including an unlinked first reply. */
export function collectResults(run: RunRecord, items: RunItemView[]): { summary?: string; more?: string } {
  const results = items.flatMap(item => {
    const text = resultItemSummary(item);
    return text ? [{ text, entry: linkedMessageId(resultEvidenceIds(item)), revision: resultRevision(item) }] : [];
  });
  if (!results.length) return {};
  const plan = readPlan(run.more_messages);
  let list = plan.messages ? plan.messages.map((reply) => ({ ...reply })) : legacyReplies(plan);
  const versions = new Map((plan.versions ?? []).map((item) => [item.entry, item.revision] as const));
  let changed = !plan.messages && list.length > 0;
  for (const result of results) {
    const parts = sayParts(result.text);
    // A quiet result with no message id ends an empty wait. It does not hide another answer.
    if (!result.entry && parts.length === 0 && silentProtocol(result.text)) {
      const summaryVisible = sayParts(run.summary?.trim() ?? "").length > 0;
      if (!plan.messages && list.length === 0 && !summaryVisible) changed = true;
      continue;
    }
    const next = applyVersion(list, versions, result.entry, result.revision, parts);
    if (next.changed) {
      list = next.list;
      changed = true;
    }
  }
  if (!changed) return {};
  plan.messages = list;
  plan.versions = [...versions].map(([entry, revision]) => ({ entry, revision }));
  plan.later = [];
  plan.primary = null;
  const more = JSON.stringify(plan);
  const stored = run.summary?.trim() ?? "";
  return {
    ...(stored ? {} : { summary: results[0]?.text }),
    more: more === run.more_messages ? undefined : more,
  };
}

/** Projects saved run and inbox facts. No execution, scheduling or network access. */
export class MessageProjector {
  constructor(
    private readonly store: AgentStore,
    private readonly stamp: () => string,
    private readonly append: (body: string, taskId: string | null, id: string) => BubbleRecord,
  ) {}

  showPrimary(run: RunRecord, index: number, body: string, taskId: string | null): void {
    const plan = readPlan(run.more_messages);
    const legacy = run.more_messages ? null : this.store.meta(`summary_entry:${run.run_id}`);
    const entry = index === 0 ? plan.primary ?? legacy : null;
    const text = index === 0 && plan.primaryText ? plan.primaryText : body;
    this.showReply(run, entry, this.withTaskOrigin(run, text), taskId ?? run.task_id, `b-${run.run_id}-${index}`, "0", index);
  }

  /** Result items already name the messages, so the terminal summary is not shown again. */
  usesResultList(run: RunRecord): boolean {
    return !!readPlan(run.more_messages).messages;
  }

  /**
   * What a sealed run can show.
   * An empty message list is explicit silence, including a quiet result that
   * cited no message. No list and no summary is still missing.
   */
  resultFace(run: RunRecord): "visible" | "silent" | "missing" {
    const plan = readPlan(run.more_messages);
    if (plan.messages) return plan.messages.length > 0 ? "visible" : "silent";
    const summary = run.summary?.trim() ?? "";
    if (!summary) return "missing";
    if (sayParts(summary).length > 0) return "visible";
    const actions = parseAgentText(summary);
    if (actions.length > 0 && actions.every((action) => action.type === "quiet" || action.type === "note")) {
      return "silent";
    }
    return "visible";
  }

  showAdditional(run: RunRecord): void {
    const plan = readPlan(run.more_messages);
    const prefix = `b-${run.run_id}-`;
    if (plan.messages) {
      for (const bubble of this.store.bubbles()) {
        const rest = bubble.id.startsWith(prefix) ? bubble.id.slice(prefix.length) : "";
        // Question, send, and memory rows share this id and stay on the page.
        if (/^\d+$/.test(rest) && bubble.kind === "text") this.store.deleteBubble(bubble.id);
      }
    }
    const replies = plan.messages ?? plan.later;
    const used = new Set<string>();
    replies.forEach(({ text, entry }, index) => {
      const fallback = `${prefix}m${index}`;
      used.add(entry ?? fallback);
      this.showReply(run, entry, this.withTaskOrigin(run, text), run.task_id, fallback, "1", index);
    });
    if (plan.messages) {
      for (const bubble of this.store.bubbles()) {
        const rest = bubble.id.startsWith(prefix) ? bubble.id.slice(prefix.length) : "";
        if (/^m\d+$/.test(rest) && !used.has(bubble.id)) this.store.deleteBubble(bubble.id);
      }
      const visible = new Set(replies.flatMap((reply) => [reply.entry, reply.version].filter((id): id is string => !!id)));
      for (const version of plan.versions ?? []) {
        if (!visible.has(version.entry)) this.store.deleteBubble(version.entry);
      }
    }
  }

  // Keep linked and unlinked replies in the same order even when pages arrive separately.
  private showReply(
    run: RunRecord, entry: string | null, text: string, taskId: string | null,
    fallback: string, group: "0" | "1", index: number,
  ): void {
    const anchor = run.bubble_id ? this.store.bubble(run.bubble_id) : null;
    const at = anchor ? `${anchor.created_at}/result/${group}/${String(index).padStart(10, "0")}` : undefined;
    if (entry) {
      this.adoptLinkedAnswer(run, entry, text, taskId, at);
      return;
    }
    const bubble = this.store.bubble(fallback) ?? this.append(text, taskId, fallback);
    if (bubble.body !== text || bubble.task_id !== taskId || (at && bubble.created_at !== at)) {
      this.store.updateBubble(fallback, { body: text, task_id: taskId, created_at: at ?? bubble.created_at });
    }
  }

  /** A background result names the request that started its task. */
  private withTaskOrigin(run: RunRecord, text: string): string {
    if (!run.task_id) return text;
    const task = this.store.tasks().find((item) => item.id === run.task_id);
    const origin = task?.origin_bubble_id ? this.store.bubble(task.origin_bubble_id) : null;
    const request = origin?.body.trim() ?? "";
    if (!request) return text;
    const suffix = `\n\n关于「${request}」`;
    return text.endsWith(suffix) ? text : `${text}${suffix}`;
  }

  verifiedAnswer(requestId: string, threadId: string): boolean {
    for (const bubble of this.store.bubbles()) {
      if (bubble.kind !== "text" || this.store.meta(`fact_verified:${bubble.id}`) !== "1") continue;
      const raw = this.store.meta(`fact_bind:${bubble.id}`);
      if (!raw) continue;
      try {
        const bound = JSON.parse(raw) as { requestId?: unknown; speaker?: unknown; threadId?: unknown };
        if (bound.requestId === requestId && bound.speaker === "assistant" && bound.threadId === threadId) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  /**
   * The stored request belongs to this session when exactly one run there copied it.
   * The same id on another session does not own a fact from this session.
   * Text is not a match.
   */
  private requestOwned(threadId: string, requestId: string | undefined): boolean {
    if (!requestId || !threadId) return false;
    let count = 0;
    for (const run of this.store.runs()) {
      if ((run.source_thread_id?.trim() ?? "") !== threadId) continue;
      if (this.runOwnsRequest(run, requestId)) count += 1;
    }
    return count === 1;
  }

  private runOwnsRequest(run: RunRecord, requestId: string): boolean {
    if (this.store.meta(`prompt_request:${run.run_id}`) === requestId) return true;
    const bubble = run.bubble_id ? this.store.bubble(run.bubble_id) : null;
    if (!bubble) return false;
    if (bubble.client_request_id === requestId) return true;
    const saved = bubble.start_request ? parseStartRequest(bubble.start_request) : null;
    return saved?.clientRequestId === requestId;
  }

  showActivityFact(threadId: string, fact: ThreadActivityFact): void {
    if (!fact.id) return;
    const label = activityFactLabel(fact);
    if (label === "activity" && !fact.payload) return;
    const owned = this.requestOwned(threadId, fact.request_id);
    const body = owned ? label : `来源会话 · ${label}`;
    const id = activityFactId(fact.id);
    if (owned) this.store.setMeta(`fact_verified:${id}`, "1");
    this.rememberFact(id, threadId, fact.request_id, fact.occurred_at);
    const existing = this.store.bubble(id);
    const at = this.factAt(threadId, owned ? fact.request_id : undefined, fact.occurred_at, fact.id)
      ?? existing?.created_at
      ?? this.stamp();
    if (existing) {
      if (existing.body !== body || existing.note !== (fact.payload ?? null) || existing.created_at !== at) {
        this.store.updateBubble(id, { body, note: fact.payload ?? null, created_at: at });
      }
      return;
    }
    this.store.insertBubble({
      id,
      role: "system",
      kind: "activity",
      body,
      client_id: null,
      task_id: null,
      turn_state: "done",
      note: fact.payload ?? null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: at,
    });
  }

  /**
   * A bound detail for this turn. It is not an answer and it does not run an action.
   * QUIET leaves no bubble. NOTE and an operation without a receipt stay folded.
   */
  private keepSilentRecord(
    id: string,
    threadId: string,
    message: ThreadSourceMessage,
    kind: "quiet" | "note",
  ): void {
    if (kind === "quiet") {
      if (this.store.bubble(id)) this.store.deleteBubble(id);
      return;
    }
    this.keepBoundRecord(id, threadId, message, "");
  }

  private keepBoundRecord(id: string, threadId: string, message: ThreadSourceMessage, body: string): void {
    this.store.setMeta(`fact_record:${id}`, "1");
    this.store.setMeta(`fact_verified:${id}`, "1");
    const existing = this.store.bubble(id);
    const at = this.factAt(threadId, message.request_id, message.occurred_at, message.id)
      ?? existing?.created_at
      ?? this.stamp();
    if (existing) {
      if (existing.kind !== "source" || existing.role !== "system" || existing.body !== body || existing.note !== message.text || existing.created_at !== at) {
        this.store.updateBubble(id, { kind: "source", role: "system", body, note: message.text, created_at: at });
      }
      return;
    }
    this.store.insertBubble({
      id,
      role: "system",
      kind: "source",
      body,
      client_id: null,
      task_id: null,
      turn_state: "done",
      note: message.text,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: at,
    });
  }

  showSourceMessage(threadId: string, message: ThreadSourceMessage): void {
    if (!message.id || !message.text.trim()) return;
    const id = sourceMessageId(message.id);
    if (this.store.meta(`fact_text:${id}`) !== message.text) this.store.setMeta(`fact_text:${id}`, message.text);
    const shown = displayReply(message.text);
    const existing = this.store.bubble(id);
    // Source replay cannot downgrade a rendered answer to its raw protocol body.
    if (this.store.meta(`rendered:${id}`) === "1") {
      const note = existing ? keptProtocolNote(existing.body, message.text) : null;
      if (existing && note && existing.note !== note) {
        this.store.setMeta(`fact_record:${id}`, "1");
        this.store.updateBubble(id, { note });
      }
      return;
    }
    const associated = message.speaker === "assistant" && this.requestOwned(threadId, message.request_id);
    this.rememberFact(id, threadId, message.request_id, message.occurred_at, message.speaker);
    if (associated && silentProtocol(message.text)) {
      this.keepSilentRecord(id, threadId, message, silentProtocol(message.text)!);
      return;
    }
    if (associated && pendingOperation(message.text)) {
      this.keepBoundRecord(id, threadId, message, "没有执行回执，不会在这里执行。");
      return;
    }
    // A visible SAY is the bubble. The raw protocol stays in the note and is not executed here.
    const visible = associated && shown.body && shown.detail
      ? shown
      : { body: message.text, detail: null as string | null };
    if (this.store.meta(`fact_verified:${id}`) === "1") {
      const verified = this.store.bubble(id);
      if (verified && (verified.body !== visible.body || verified.note !== visible.detail)) {
        this.store.updateBubble(id, { body: visible.body, note: visible.detail });
      }
      return;
    }
    const at = this.factAt(threadId, associated ? message.request_id : undefined, message.occurred_at, message.id)
      ?? existing?.created_at
      ?? this.stamp();
    if (associated) {
      this.store.setMeta(`fact_verified:${id}`, "1");
      if (visible.detail) this.store.setMeta(`fact_record:${id}`, "1");
      if (existing) {
        if (existing.body !== visible.body || existing.note !== visible.detail || existing.created_at !== at || existing.kind !== "text" || existing.role !== "agent") {
          this.store.updateBubble(id, { body: visible.body, note: visible.detail, created_at: at, kind: "text", role: "agent" });
        }
        return;
      }
      this.store.insertBubble({
        id,
        role: "agent",
        kind: "text",
        body: visible.body,
        client_id: null,
        task_id: null,
        turn_state: "done",
        note: visible.detail,
        client_request_id: null,
        steer_run_id: null,
        start_request: null,
        seq: null,
        created_at: at,
      });
      return;
    }
    const note = "来源会话，未归属到某一轮";
    if (existing) {
      if (existing.body !== message.text || existing.note !== note || existing.created_at !== at) {
        this.store.updateBubble(id, { body: message.text, note, created_at: at });
      }
      return;
    }
    this.store.insertBubble({
      id,
      role: "system",
      kind: "source",
      body: message.text,
      client_id: null,
      task_id: null,
      turn_state: "done",
      note,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: at,
    });
  }

  /**
   * Sit a verified fact just after the message whose request id it copied.
   * An unbound fact has no anchor. A shared source session is not one:
   * that would place a late reply under an unrelated question.
   * The event time only orders facts within that message.
   * Without that message yet, keep the previous place instead of inventing a new one.
   */
  private factAt(threadId: string, requestId: string | undefined, occurredAt: string | undefined, eventId: string): string | null {
    const anchor = requestId ? this.bubbleForRequest(requestId, threadId) : null;
    const when = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : "";
    return anchor ? `${anchor.created_at}/${when}/${eventId}` : null;
  }

  /** Remember which request a saved fact copied, so a later run item can attach it. */
  private rememberFact(
    id: string,
    threadId: string,
    requestId: string | undefined,
    occurredAt: string | undefined,
    speaker?: string,
  ): void {
    const payload = JSON.stringify({
      threadId,
      requestId: requestId ?? "",
      occurredAt: occurredAt ?? "",
      speaker: speaker ?? "",
    });
    if (this.store.meta(`fact_bind:${id}`) !== payload) this.store.setMeta(`fact_bind:${id}`, payload);
  }

  /**
   * A fact may arrive before the run item that copies its request id.
   * Attach it once that id is one this assistant stored. Do not use the text to decide.
   */
  reconcileBoundFacts(): void {
    for (const bubble of this.store.bubbles()) {
      const eventId = bubble.id.startsWith("b-src-")
        ? bubble.id.slice("b-src-".length)
        : bubble.id.startsWith("b-act-")
          ? bubble.id.slice("b-act-".length)
          : "";
      if (!eventId || this.store.meta(`rendered:${bubble.id}`) === "1") continue;
      const raw = this.store.meta(`fact_bind:${bubble.id}`);
      if (!raw) continue;
      let bound: { threadId?: unknown; requestId?: unknown; occurredAt?: unknown; speaker?: unknown };
      try {
        bound = JSON.parse(raw) as { threadId?: unknown; requestId?: unknown; occurredAt?: unknown; speaker?: unknown };
      } catch {
        continue;
      }
      const requestId = typeof bound.requestId === "string" && bound.requestId ? bound.requestId : undefined;
      const occurredAt = typeof bound.occurredAt === "string" && bound.occurredAt ? bound.occurredAt : undefined;
      const speaker = typeof bound.speaker === "string" ? bound.speaker : "";
      const thread = typeof bound.threadId === "string" ? bound.threadId : "";
      const owned = this.requestOwned(thread, requestId);
      const anchor = owned && requestId ? this.bubbleForRequest(requestId, thread) : null;
      const when = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : "";
      const at = anchor ? `${anchor.created_at}/${when}/${eventId}` : bubble.created_at;
      if (bubble.id.startsWith("b-act-")) {
        const bare = bubble.body.replace(/^来源会话 · /, "");
        const body = owned ? bare : `来源会话 · ${bare}`;
        if (owned) this.store.setMeta(`fact_verified:${bubble.id}`, "1");
        if (bubble.body !== body || bubble.created_at !== at) this.store.updateBubble(bubble.id, { body, created_at: at });
        continue;
      }
      if (speaker !== "assistant" || !owned) continue;
      const text = this.store.meta(`fact_text:${bubble.id}`) || bubble.body;
      const source: ThreadSourceMessage = {
        id: eventId,
        text,
        request_id: requestId,
        occurred_at: occurredAt,
        speaker: "assistant",
      };
      const silent = silentProtocol(text);
      if (silent) {
        this.keepSilentRecord(bubble.id, thread, source, silent);
        continue;
      }
      if (pendingOperation(text)) {
        this.keepBoundRecord(bubble.id, thread, source, "没有执行回执，不会在这里执行。");
        continue;
      }
      const shown = displayReply(text);
      const body = shown.detail && shown.body ? shown.body : text;
      const note = shown.detail && shown.body ? shown.detail : null;
      this.store.setMeta(`fact_verified:${bubble.id}`, "1");
      if (note) this.store.setMeta(`fact_record:${bubble.id}`, "1");
      if (bubble.kind !== "text" || bubble.role !== "agent" || bubble.body !== body || bubble.note !== note || bubble.created_at !== at) {
        this.store.updateBubble(bubble.id, { kind: "text", role: "agent", body, note, created_at: at });
      }
    }
  }

  factThreadId(id: string): string | null {
    return this.factBinding(id).threadId ?? null;
  }

  private factBinding(id: string): { threadId?: string; speaker?: string; occurredAt?: string } {
    const raw = this.store.meta(`fact_bind:${id}`);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as { threadId?: unknown; speaker?: unknown; occurredAt?: unknown };
      const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
      return { threadId: text(parsed.threadId), speaker: text(parsed.speaker), occurredAt: text(parsed.occurredAt) };
    } catch {
      return {};
    }
  }

  entryProjection(bubble: BubbleRecord): EntryProjection | undefined {
    const bound = this.factBinding(bubble.id);
    return projectEntry({
      id: bubble.id,
      kind: bubble.kind,
      body: bubble.body,
      threadId: bound.threadId ?? null,
      verified: this.store.meta(`fact_verified:${bubble.id}`) === "1",
      record: this.store.meta(`fact_record:${bubble.id}`) === "1",
      speaker: bound.speaker,
      occurredAt: bound.occurredAt,
    });
  }

  /**
   * Show a verified result on the source entry it cites.
   * A source row that arrived earlier is updated in place.
   * This does not create a second bubble and does not start a run.
   */
  private adoptLinkedAnswer(run: RunRecord, id: string, body: string, taskId: string | null, position?: string): void {
    this.store.setMeta(`rendered:${id}`, "1");
    const threadId = run.source_thread_id?.trim() ?? "";
    const requestId = this.store.meta(`prompt_request:${run.run_id}`) || undefined;
    this.rememberFact(id, threadId, requestId, undefined, "assistant");
    this.store.setMeta(`fact_verified:${id}`, "1");
    const existing = this.store.bubble(id);
    const at = position ?? existing?.created_at ?? this.stamp();
    const note = keptProtocolNote(body, existing?.note);
    if (note) this.store.setMeta(`fact_record:${id}`, "1");
    if (existing) {
      if (existing.body !== body || existing.kind !== "text" || existing.role !== "agent" || existing.note !== note || existing.task_id !== taskId || existing.created_at !== at) {
        this.store.updateBubble(id, { body, kind: "text", role: "agent", note, task_id: taskId, created_at: at });
      }
      return;
    }
    this.store.insertBubble({
      id,
      role: "agent",
      kind: "text",
      body,
      client_id: null,
      task_id: taskId,
      turn_state: "done",
      note: null,
      client_request_id: null,
      steer_run_id: null,
      start_request: null,
      seq: null,
      created_at: at,
    });
  }

  private bubbleForRequest(requestId: string, threadId: string): BubbleRecord | null {
    if (!this.requestOwned(threadId, requestId)) return null;
    for (const run of this.store.runs()) {
      if ((run.source_thread_id?.trim() ?? "") !== threadId || !run.bubble_id) continue;
      if (!this.runOwnsRequest(run, requestId)) continue;
      return this.store.bubble(run.bubble_id);
    }
    return null;
  }
}
