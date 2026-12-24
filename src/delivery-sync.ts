import { dailyRequest, dailyTitleKey } from "./daily";
import type { ScheduleDelivery } from "./kernel";
import { displayReply } from "./protocol";
import type { AgentStore, BubbleRecord } from "./store";

/** Reads after a non-empty page. One page is not proof that the feed has settled. */
export const DELIVERY_READ_LIMIT = 20;

/**
 * Merges schedule facts, then shows a notify once the feed is caught up.
 * Cancel and quiet win over a report that has not been shown.
 * A shown report is not withdrawn and is not shown again.
 * This does not start a run.
 */
export class DeliverySync {
  constructor(
    private readonly store: AgentStore,
    private readonly stamp: () => string,
    private readonly show: (body: string, id: string) => void,
    private readonly onShown?: (row: { key: string; schedule_id: string; destination_id: string }) => void,
  ) {}

  /** Record one fact. Display waits until the feed is caught up. */
  ingest(delivery: ScheduleDelivery): void {
    this.store.transaction(() => this.ingestOne(delivery));
  }

  private ingestOne(delivery: ScheduleDelivery): void {
    const key = delivery.key.trim();
    const scheduleId = delivery.schedule_id.trim();
    const runId = delivery.run_id.trim();
    const destinationId = delivery.destination_id.trim();
    if (!key || !scheduleId || !runId || !destinationId) return;
    const body = delivery.body?.trim() ?? "";
    const disposition = delivery.disposition === "notify" && !body && delivery.result_kind !== "truncated" ? "quiet" : delivery.disposition;
    if (delivery.scope === "occurrence" && (disposition === "quiet" || disposition === "cancelled")) {
      const hold = holdKey(delivery);
      if (hold) this.store.setMeta(hold, disposition);
    }
    const existing = this.store.delivery(key);
    const revision = delivery.revision ?? 0;
    if (existing) {
      const incomingApp = delivery.app_id?.trim() || "";
      const incomingOccurrence = delivery.occurrence_id?.trim() || "";
      const incomingMessage = delivery.message_id?.trim() || "";
      if (existing.destination_id !== destinationId) return;
      if (existing.schedule_id !== scheduleId) return;
      if (existing.app_id && incomingApp && existing.app_id !== incomingApp) return;
      if (existing.occurrence_id && incomingOccurrence && existing.occurrence_id !== incomingOccurrence) return;
      if (existing.message_id && incomingMessage && existing.message_id !== incomingMessage) return;
      const identity = !existing.message_id && incomingMessage ? incomingMessage : undefined;
      if (existing.shown || existing.disposition === "cancelled" || existing.disposition === "quiet") {
        if (identity) this.store.updateDelivery(key, { message_id: identity });
        return;
      }
      if (disposition === "cancelled" || disposition === "quiet") {
        this.store.updateDelivery(key, { disposition, shown: 0, ...(identity ? { message_id: identity } : {}) });
        return;
      }
      if (disposition !== "notify" && disposition !== "failed") return;
      if (revision < (existing.revision ?? 0)) {
        if (identity) this.store.updateDelivery(key, { message_id: identity });
        return;
      }
      if (revision === (existing.revision ?? 0)) {
        const storedVisible = displayReply(existing.body ?? "").body.trim();
        const incomingVisible = displayReply(body).body.trim();
        if (storedVisible || !incomingVisible) {
          if (identity) this.store.updateDelivery(key, { message_id: identity });
          return;
        }
      }
      this.store.updateDelivery(key, {
        body: body || null,
        disposition,
        revision,
        shown: 0,
        result_kind: delivery.result_kind ?? null,
        ...(identity ? { message_id: identity } : {}),
      });
      return;
    }
    if (this.store.delivery(key)) return;
    this.store.insertDelivery({
      key,
      schedule_id: scheduleId,
      run_id: runId,
      destination_id: destinationId,
      app_id: delivery.app_id?.trim() || null,
      request_id: delivery.request_id?.trim() || null,
      message_id: delivery.message_id?.trim() || null,
      occurrence_id: delivery.occurrence_id?.trim() || null,
      scope: delivery.scope ?? null,
      revision,
      body: body || null,
      disposition,
      result_kind: delivery.result_kind ?? null,
      feed_seq: this.feedSeq(delivery.seq),
      shown: 0,
      created_at: this.stamp(),
    });
  }

  /**
   * Show each unshown notify whose destination is already known.
   * Call this only after an empty page, or when this kernel has no delivery feed.
   */
  project(): void {
    for (const row of this.store.deliveries()) {
      if (row.shown) continue;
      if (row.disposition === "failed") {
        this.projectFailure(row);
        continue;
      }
      if (row.disposition !== "notify") continue;
      const body = row.body?.trim() ?? "";
      if (!body) continue;
      // Unattended flows use REPLY as a standalone header. Routing and
      // disposition come exclusively from the delivery record.
      const visible = displayReply(body.replace(/^REPLY[ \t]*\r?\n/, "")).body.trim();
      if (!visible) continue;
      if (row.app_id && row.app_id !== "regenic.agent") continue;
      if (this.held(row)) continue;
      const target = this.resolve(row.destination_id, row.schedule_id);
      if (!target.known) continue;
      const title = this.store.meta(dailyTitleKey(row.schedule_id))?.trim() || "";
      const citation = deliveryCitation(title, row.request_id, target.bubble);
      const text = row.result_kind === "truncated"
        ? cited(`${visible}\n回答已截断`, citation)
        : cited(visible, citation);
      this.store.transaction(() => {
        const current = this.store.delivery(row.key);
        if (!current || current.shown || current.disposition !== "notify" || this.held(current)) return;
        this.store.updateDelivery(row.key, { shown: 1 });
        this.show(text, `b-del-${row.key}`);
        this.onShown?.(row);
      });
    }
  }

  /**
   * The destination is confirmed on its own. A saved request binding cannot
   * make an unknown destination deliverable. It is used as the citation only
   * when that message belongs to the destination that was just confirmed.
   */
  private projectFailure(row: { key: string; schedule_id: string; destination_id: string; body: string | null; app_id?: string | null }): void {
    if (row.app_id && row.app_id !== "regenic.agent") return;
    const target = this.resolve(row.destination_id, row.schedule_id);
    if (!target.known) return;
    const title = this.store.meta(dailyTitleKey(row.schedule_id))?.trim() || "定时任务";
    const reason = row.body?.trim() || "failed";
    const earlier = this.failureStreak(row) > 0;
    const body = earlier
      ? `${title} 连续失败：${reason}。不会重新执行。`
      : `${title} 失败：${reason}。已记在任务里，不会重新执行。`;
    this.store.transaction(() => {
      const current = this.store.delivery(row.key);
      if (!current || current.shown || current.disposition !== "failed") return;
      this.store.updateDelivery(row.key, { shown: 1 });
      this.show(body, `b-del-${row.key}`);
      if (!earlier && target.bubble) this.store.updateBubble(target.bubble.id, { note: body });
    });
  }

  /** Failures since the last success on this schedule and destination, counted by run. */
  private failureStreak(row: { key: string; schedule_id: string; destination_id: string }): number {
    let streak = 0;
    const seen = new Set<string>();
    for (const item of this.store.deliveries()) {
      if (item.schedule_id !== row.schedule_id || item.destination_id !== row.destination_id) continue;
      if (item.key === row.key) break;
      if (item.disposition === "notify" || item.disposition === "quiet") {
        streak = 0;
        seen.clear();
        continue;
      }
      if (item.disposition !== "failed" || seen.has(item.run_id)) continue;
      seen.add(item.run_id);
      streak += 1;
    }
    return streak;
  }

  private feedSeq(seq: number | undefined): number {
    if (seq != null && Number.isInteger(seq) && seq > 0) {
      const meta = Number(this.store.meta("delivery_feed_seq") ?? "0");
      if (seq > meta) this.store.setMeta("delivery_feed_seq", String(seq));
      return seq;
    }
    return this.nextFeedSeq();
  }

  private nextFeedSeq(): number {
    const saved = this.store.deliveries().reduce((max, row) => Math.max(max, row.feed_seq ?? 0), 0);
    const meta = Number(this.store.meta("delivery_feed_seq") ?? "0");
    const next = Math.max(saved, Number.isFinite(meta) ? meta : 0) + 1;
    this.store.setMeta("delivery_feed_seq", String(next));
    return next;
  }

  private held(row: { app_id?: string | null; destination_id: string; schedule_id: string; occurrence_id?: string | null }): boolean {
    const key = holdKey(row);
    if (!key) return false;
    const decision = this.store.meta(key);
    return decision === "quiet" || decision === "cancelled";
  }

  private resolve(destinationId: string, scheduleId: string): { known: boolean; bubble: BubbleRecord | null } {
    const direct = this.store.bubble(destinationId);
    if (direct) {
      this.store.setMeta(`schedule_origin:${scheduleId}`, direct.id);
      return { known: true, bubble: direct };
    }
    const runs = this.store.runs().filter((item) => item.source_thread_id === destinationId && item.bubble_id);
    if (runs.length === 0) return { known: false, bubble: null };
    const boundId = this.store.meta(`schedule_origin:${scheduleId}`);
    const bound = boundId ? this.store.bubble(boundId) : null;
    if (bound && runs.some((item) => item.bubble_id === bound.id)) {
      return { known: true, bubble: bound };
    }
    if (runs.length > 1) return { known: true, bubble: null };
    const only = this.store.bubble(runs[0]?.bubble_id ?? "");
    if (!only) return { known: false, bubble: null };
    return { known: true, bubble: only };
  }
}

function holdKey(row: {
  app_id?: string | null;
  destination_id: string;
  schedule_id: string;
  occurrence_id?: string | null;
}): string | null {
  const occurrence = row.occurrence_id?.trim();
  if (!occurrence) return null;
  return `delivery-hold:${JSON.stringify([
    row.app_id?.trim() || "",
    row.destination_id,
    row.schedule_id,
    occurrence,
  ])}`;
}

function deliveryCitation(title: string, requestId: string | null | undefined, bubble: BubbleRecord | null): string | null {
  const request = bubble?.body.trim() ?? "";
  if (request && dailyRequest(request)) return request;
  return title || verifiedRequest(requestId, bubble);
}

function verifiedRequest(requestId: string | null | undefined, bubble: BubbleRecord | null): string | null {
  if (!bubble) return null;
  const text = bubble.body.trim();
  if (!text) return null;
  const id = requestId?.trim();
  if (!id) return text;
  if (id === bubble.id || id === bubble.client_request_id) return text;
  return null;
}

function cited(body: string, request: string | null): string {
  if (!request) return body;
  const suffix = `\n\n关于「${request}」`;
  return body.endsWith(suffix) ? body : `${body}${suffix}`;
}
