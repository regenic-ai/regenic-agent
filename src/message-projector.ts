import { activityFactLabel, resultEvidenceIds, type RunItemView, type ThreadActivityFact, type ThreadSourceMessage, type ThreadStatusFact } from "./kernel";
import { activityFactId, linkedMessageId, projectEntry, sourceMessageId, statusFactId, type EntryProjection } from "./projection";
import { memoryResult, reconcileMemoryReply } from "./memory-feedback";
import { parseStartRequest } from "./start-request";
import type { AgentStore, BubbleRecord, RunRecord } from "./store";
import type { RunOwner } from "./orchestration";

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

export function readPlan(raw: string | null): ResultPlan {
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
  const body = text.trim();
  if (!body || body === "QUIET") return [];
  return [body];
}

function citedResult(item: RunItemView): { text: string; entry: string | null; revision: number } | null {
  if (item.kind !== "result" || item.body.identity === "ambiguous") return null;
  const entry = linkedMessageId(resultEvidenceIds(item));
  const revision = resultRevision(item);
  const summary = typeof item.body.summary === "string" ? item.body.summary : "";
  if (summary.trim()) return { text: summary, entry, revision };
  // A newer cited revision with no visible text withdraws the message.
  if (entry && typeof item.body.revision === "number") return { text: "", entry, revision };
  return null;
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
  const results = items.flatMap((item) => {
    const cited = citedResult(item);
    return cited ? [cited] : [];
  });
  if (!results.length) return {};
  const plan = readPlan(run.more_messages);
  let list = plan.messages ? plan.messages.map((reply) => ({ ...reply })) : legacyReplies(plan);
  const versions = new Map((plan.versions ?? []).map((item) => [item.entry, item.revision] as const));
  let changed = !plan.messages && list.length > 0;
  for (const result of results) {
    const parts = sayParts(result.text);
    // A quiet result with no message id ends an empty wait. It does not hide another answer.
    if (!result.entry && parts.length === 0 && result.text.trim() === "QUIET") {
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
    private readonly owners: RunOwner,
    private readonly stamp: () => string,
    private readonly append: (body: string, taskId: string | null, id: string) => BubbleRecord,
  ) {}

  showPrimary(run: RunRecord, index: number, body: string, taskId: string | null): void {
    if (this.owners.owns(run.task_id)) return;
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
    if (summary === "QUIET") return "silent";
    return "visible";
  }

  showAdditional(run: RunRecord): void {
    if (this.owners.owns(run.task_id)) return;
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
    const receipt = run.role === "front" ? this.store.meta("memory_result:" + run.run_id) : null;
    if (receipt) text = reconcileMemoryReply(text, memoryResult(receipt));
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
    const anchor = this.factAnchor(threadId, fact.request_id, fact.occurred_at);
    const owned = anchor !== null;
    const body = owned ? label : `来源会话 · ${label}`;
    const id = this.activityIdentity(threadId, fact);
    const duplicate = activityFactId(fact.id);
    if (duplicate !== id && this.store.bubble(duplicate)) this.store.deleteBubble(duplicate);
    if (owned) this.store.setMeta(`fact_verified:${id}`, "1");
    this.rememberFact(id, threadId, fact.request_id, fact.occurred_at, undefined, fact.native_type);
    const existing = this.store.bubble(id);
    if (existing) {
      const at = owned ? this.factAt(anchor, fact.occurred_at, fact.id) : null;
      const earlier = Boolean(at && at < existing.created_at);
      if (existing.body !== body || existing.note !== (fact.payload ?? null) || earlier) {
        this.store.updateBubble(id, {
          body,
          note: fact.payload ?? null,
          ...(earlier && at ? { created_at: at } : {}),
        });
      }
      return;
    }
    const at = this.factAt(anchor, fact.occurred_at, fact.id) ?? this.stamp();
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

  showThreadStatus(threadId: string, fact: ThreadStatusFact): void {
    if (!fact.id) return;
    const id = statusFactId(fact.id);
    const ended = fact.turn_state === "ended";
    const body = ended ? "来源会话已结束" : fact.turn_state === "open" || fact.activity === "working"
      ? "来源会话进行中"
      : "来源会话状态";
    this.rememberFact(id, threadId, fact.request_id, fact.occurred_at, undefined, fact.native_type, fact.turn_state, fact.turn_ok);
    const anchor = this.factAnchor(threadId, fact.request_id, fact.occurred_at);
    if (anchor) this.store.setMeta(`fact_verified:${id}`, "1");
    const existing = this.store.bubble(id);
    const at = this.factAt(anchor, fact.occurred_at, fact.id)
      ?? (fact.occurred_at && Number.isFinite(Date.parse(fact.occurred_at)) ? fact.occurred_at : undefined)
      ?? existing?.created_at
      ?? this.stamp();
    if (existing) {
      if (existing.body !== body || existing.created_at !== at) {
        this.store.updateBubble(id, { body, created_at: at });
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
      note: null,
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
    const existing = this.store.bubble(id);
    if (this.store.meta(`rendered:${id}`) === "1") return;
    const requested = message.speaker === "assistant" && this.requestOwned(threadId, message.request_id);
    const answered = message.speaker === "assistant" && !message.request_id ? this.answeredQuestion(threadId, message.occurred_at) : null;
    const associated = requested || answered !== null;
    this.rememberFact(id, threadId, message.request_id, message.occurred_at, message.speaker);
    const visible = { body: message.text.replace(/\r\n/g, "\n").trim(), detail: null as string | null };
    if (this.store.meta(`fact_verified:${id}`) === "1") {
      const verified = this.store.bubble(id);
      if (verified && (verified.body !== visible.body || verified.note !== visible.detail)) {
        this.store.updateBubble(id, { body: visible.body, note: visible.detail });
      }
      return;
    }
    const at = this.factAt(
      requested && message.request_id ? this.bubbleForRequest(message.request_id, threadId) : answered,
      message.occurred_at,
      message.id,
    )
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
  /** Revisions of one connector step share a bubble. The first event id names it. */
  private activityIdentity(threadId: string, fact: ThreadActivityFact): string {
    const source = fact.source_id?.trim() ?? "";
    if (!source) return activityFactId(fact.id);
    const key = `fact_external:${threadId}:${source}`;
    const prior = this.store.meta(key);
    if (prior) return prior;
    const id = activityFactId(fact.id);
    this.store.setMeta(key, id);
    return id;
  }

  private factAt(anchor: BubbleRecord | null, occurredAt: string | undefined, eventId: string): string | null {
    const when = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : "";
    return anchor ? `${anchor.created_at}/${when}/${eventId}` : null;
  }

  /**
   * The user bubble this step belongs to.
   * A matching request id wins. Otherwise the step belongs to the latest
   * front turn on this session that started at or before the step's time.
   * That compares the assistant's clock with the executor's, so a step is
   * placed by its first occurrence and only ever moved earlier.
   */
  private factAnchor(threadId: string, requestId: string | undefined, occurredAt: string | undefined): BubbleRecord | null {
    if (this.requestOwned(threadId, requestId) && requestId) return this.bubbleForRequest(requestId, threadId);
    const run = this.windowRun(threadId, occurredAt);
    return run?.bubble_id ? this.store.bubble(run.bubble_id) : null;
  }

  /** Never use the enqueue time as the start of a later turn on the same thread. */
  dispatchedAt(run: RunRecord): string | undefined {
    if (!run.bubble_id) return undefined;
    const sent = this.store.meta("dispatched_at:" + run.bubble_id);
    if (sent) return sent;
    // Older queues have no dispatch timestamp. A blocking question provides
    // a lower bound, but only for the exact predecessor on the same session.
    const queued = this.store.bubble(run.bubble_id);
    const prior = queued?.steer_run_id;
    if (!prior || prior === run.run_id || !run.source_thread_id ||
      this.store.run(prior)?.source_thread_id !== run.source_thread_id) return undefined;
    return this.store.cardsForRun(prior)
      .filter(card => card.type === "question" && card.status === "done")
      .map(card => this.store.meta("answered_at:" + card.id))
      .filter((time): time is string => !!time && time > queued!.created_at)
      .sort().pop();
  }

  private windowRun(threadId: string, occurredAt: string | undefined): RunRecord | null {
    if (!threadId || !occurredAt || !Number.isFinite(Date.parse(occurredAt))) return null;
    const at = Date.parse(occurredAt);
    const owned = this.store.runs()
      .filter((run) => run.role === "front" && (run.source_thread_id?.trim() ?? "") === threadId && run.bubble_id)
      .map((run) => {
        const bubble = run.bubble_id ? this.store.bubble(run.bubble_id) : null;
        const stamp = bubble?.created_at ?? "";
        const [iso, seq] = stamp.split("#");
        return { run, start: Date.parse(this.dispatchedAt(run) ?? iso ?? ""), seq: Number(seq ?? 0) };
      })
      .filter((item) => Number.isFinite(item.start))
      .sort((left, right) => left.start - right.start || left.seq - right.seq);
    let found: RunRecord | null = null;
    for (const item of owned) {
      if (item.start <= at) found = item.run;
      else break;
    }
    return found;
  }

  /**
   * The answered question an untagged reply continues.
   * The executor gets the answer as a new message, so its reply copies no request id.
   * It belongs after the latest question of this turn answered before it,
   * until another turn starts on this session.
   * Cards answered before this was recorded use the run's last item time.
   */
  private answeredQuestion(threadId: string, occurredAt: string | undefined): BubbleRecord | null {
    const run = this.windowRun(threadId, occurredAt);
    if (!run || !occurredAt) return null;
    const at = Date.parse(occurredAt);
    let found: { bubble: BubbleRecord; answered: number } | null = null;
    for (const card of this.store.cards()) {
      if (card.run_id !== run.run_id || card.type !== "question" || card.status !== "done") continue;
      const answered = Date.parse(this.store.meta(`answered_at:${card.id}`) ?? run.last_item_at ?? "");
      // Never claim an unrelated later session message just because the
      // last question on this thread once had an answer.
      if (!Number.isFinite(answered) || answered > at || at - answered > 5 * 60_000) continue;
      const bubble = this.store.bubble(card.bubble_id);
      if (bubble && (!found || answered >= found.answered)) found = { bubble, answered };
    }
    return found?.bubble ?? null;
  }

  /** Remember which request a saved fact copied, so a later run item can attach it. */
  private rememberFact(
    id: string,
    threadId: string,
    requestId: string | undefined,
    occurredAt: string | undefined,
    speaker?: string,
    nativeType?: string,
    turnState?: "open" | "ended",
    turnOk?: boolean,
  ): void {
    // A later revision can carry a newer time. The first occurrence is the
    // one that places the step, so a newer time does not replace it.
    const previous = this.store.meta(`fact_bind:${id}`);
    if (previous && occurredAt) {
      try {
        const saved = JSON.parse(previous) as { occurredAt?: unknown };
        if (typeof saved.occurredAt === "string" && saved.occurredAt && saved.occurredAt < occurredAt) {
          occurredAt = saved.occurredAt;
        }
      } catch {
        // A broken binding is replaced by this fact.
      }
    }
    const payload = JSON.stringify({
      threadId,
      requestId: requestId ?? "",
      occurredAt: occurredAt ?? "",
      speaker: speaker ?? "",
      nativeType: nativeType ?? "",
      turnState: turnState ?? "",
      ...(typeof turnOk === "boolean" ? { turnOk } : {}),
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
          : bubble.id.startsWith("b-st-")
            ? bubble.id.slice("b-st-".length)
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
      const step = bubble.id.startsWith("b-act-") || bubble.id.startsWith("b-st-");
      const anchor = step
        ? this.factAnchor(thread, requestId, occurredAt)
        : requestId && this.requestOwned(thread, requestId)
          ? this.bubbleForRequest(requestId, thread)
          : speaker === "assistant" && !requestId ? this.answeredQuestion(thread, occurredAt) : null;
      const owned = anchor !== null;
      const when = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : "";
      const at = anchor ? `${anchor.created_at}/${when}/${eventId}` : bubble.created_at;
      if (bubble.id.startsWith("b-st-")) {
        if (owned) this.store.setMeta(`fact_verified:${bubble.id}`, "1");
        if (owned && bubble.created_at !== at) this.store.updateBubble(bubble.id, { created_at: at });
        continue;
      }
      if (bubble.id.startsWith("b-act-")) {
        const bare = bubble.body.replace(/^来源会话 · /, "");
        const body = owned ? bare : `来源会话 · ${bare}`;
        if (owned) this.store.setMeta(`fact_verified:${bubble.id}`, "1");
        if (bubble.body !== body || bubble.created_at !== at) this.store.updateBubble(bubble.id, { body, created_at: at });
        continue;
      }
      if (speaker !== "assistant" || !owned) continue;
      const text = this.store.meta(`fact_text:${bubble.id}`) || bubble.body;
      const body = text.replace(/\r\n/g, "\n").trim();
      this.store.setMeta(`fact_verified:${bubble.id}`, "1");
      if (bubble.kind !== "text" || bubble.role !== "agent" || bubble.body !== body || bubble.note !== null || bubble.created_at !== at) {
        this.store.updateBubble(bubble.id, { kind: "text", role: "agent", body, note: null, created_at: at });
      }
    }
  }

  factThreadId(id: string): string | null {
    return this.factBinding(id).threadId ?? null;
  }

  private factBinding(id: string): {
    requestless?: boolean;
    threadId?: string;
    speaker?: string;
    occurredAt?: string;
    nativeType?: string;
    turnState?: "open" | "ended";
    turnOk?: boolean;
  } {
    const raw = this.store.meta(`fact_bind:${id}`);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as {
        requestId?: unknown;
        threadId?: unknown;
        speaker?: unknown;
        occurredAt?: unknown;
        nativeType?: unknown;
        turnState?: unknown;
        turnOk?: unknown;
      };
      const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
      const turnState = parsed.turnState === "open" || parsed.turnState === "ended" ? parsed.turnState : undefined;
      return {
        requestless: parsed.requestId === "",
        threadId: text(parsed.threadId),
        speaker: text(parsed.speaker),
        occurredAt: text(parsed.occurredAt),
        nativeType: text(parsed.nativeType),
        turnState,
        ...(typeof parsed.turnOk === "boolean" ? { turnOk: parsed.turnOk } : {}),
      };
    } catch {
      return {};
    }
  }

  entryProjection(bubble: BubbleRecord): EntryProjection | undefined {
    const bound = this.factBinding(bubble.id);
    const entry = projectEntry({
      id: bubble.id,
      kind: bubble.kind,
      body: bubble.body,
      threadId: bound.threadId ?? null,
      verified: this.store.meta(`fact_verified:${bubble.id}`) === "1",
      record: this.store.meta(`fact_record:${bubble.id}`) === "1",
      speaker: bound.speaker,
      occurredAt: bound.occurredAt,
      nativeType: bound.nativeType,
      turnState: bound.turnState,
      turnOk: bound.turnOk,
    });
    return bound.requestless && entry?.association === "unbound" && entry.speaker === "assistant"
      ? { ...entry, requestless: true } : entry;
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
    if (existing) {
      if (existing.body !== body || existing.kind !== "text" || existing.role !== "agent" || existing.note !== null || existing.task_id !== taskId || existing.created_at !== at) {
        this.store.updateBubble(id, { body, kind: "text", role: "agent", note: null, task_id: taskId, created_at: at });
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
