import { scheduledPrompt, sourceReply, type ScheduledPrompt } from "./source-face";

/**
 * Maps a kernel fact to one conversation entry.
 * Transport and cursors stay in the kernel client.
 * The same source id is the same entry, whichever fact arrives first.
 * Identical text is not an id.
 */

/** Conversation id for one saved source message. */
export function sourceMessageId(eventId: string): string {
  return `b-src-${eventId}`;
}

/** Conversation id for one saved activity fact. */
export function activityFactId(eventId: string): string {
  return `b-act-${eventId}`;
}

/** Conversation id for one saved thread status. */
export function statusFactId(eventId: string): string {
  return `b-st-${eventId}`;
}

/**
 * Entry for one cited event.
 * Several ids are several messages. The first id is only the entry when a
 * result summary has to land on a single already-cited message.
 */
export function linkedMessageId(evidenceIds: readonly string[]): string | null {
  const ids = [...new Set(evidenceIds.map((item) => item.trim()).filter((item) => item.length > 0))];
  return ids.length === 1 ? sourceMessageId(ids[0]) : null;
}

export interface EntryProjection {
  source_thread_id: string | null;
  association: "bound" | "unbound";
  entry_kind: "message" | "activity" | "status";
  delivery: "shown" | "unverified";
  /**
   * How the page shows this entry.
   * record is a bound detail: not an answer, and not an unbound source.
   */
  display?: "answer" | "record" | "source";
  /** The note is retained protocol text. The page folds it and does not parse it again. */
  fold_note?: boolean;
  /** Who wrote an unbound source line in its own session. */
  speaker?: "assistant" | "other";
  /** When the source session recorded it. Arrival here can be much later. */
  occurred_at?: string;
  /** The visible SAY of an unbound assistant line. The body keeps the raw text. */
  reply?: string;
  requestless?: boolean;
  /** The raw text has directives besides SAY, so the page offers it folded. */
  reply_record?: boolean;
  /** An unbound line that is a fired reminder, not something a person typed. */
  scheduled?: ScheduledPrompt;
  /** Source-native activity type, copied from the saved event. */
  native_type?: string;
  /** Copied turn boundary. Absent when the status row did not name one. */
  turn_state?: "open" | "ended";
  turn_ok?: boolean;
}

/** Typed fields for one stored source entry. Ordinary chat bubbles have none. */
export function projectEntry(input: {
  id: string;
  kind: string;
  body: string;
  threadId: string | null;
  verified: boolean;
  /** Retained protocol text, stored apart from the visible body. */
  record?: boolean;
  speaker?: string;
  occurredAt?: string;
  nativeType?: string;
  turnState?: "open" | "ended";
  turnOk?: boolean;
}): EntryProjection | undefined {
  const occurred = input.occurredAt && Number.isFinite(Date.parse(input.occurredAt))
    ? { occurred_at: input.occurredAt }
    : {};
  if (input.kind === "source") {
    const bound = input.verified && input.record === true;
    if (bound) {
      return {
        source_thread_id: input.threadId,
        association: "bound",
        entry_kind: "activity",
        delivery: "unverified",
        display: "record",
        fold_note: true,
      };
    }
    const speaker = input.speaker === "assistant" ? "assistant" : input.speaker ? "other" : undefined;
    const reply = speaker === "assistant" ? sourceReply(input.body) : null;
    const scheduled = speaker === "other" ? scheduledPrompt(input.body) : null;
    return {
      source_thread_id: input.threadId,
      association: "unbound",
      entry_kind: "message",
      delivery: "unverified",
      display: "source",
      ...(speaker ? { speaker } : {}),
      ...occurred,
      ...(reply ? { reply: reply.text } : {}),
      ...(reply && reply.record ? { reply_record: true } : {}),
      ...(scheduled ? { scheduled } : {}),
    };
  }
  if (input.kind === "activity" && input.id.startsWith("b-st-")) {
    return {
      source_thread_id: input.threadId,
      association: input.verified ? "bound" : "unbound",
      entry_kind: "status",
      delivery: "unverified",
      ...occurred,
      ...(input.nativeType ? { native_type: input.nativeType } : {}),
      ...(input.turnState ? { turn_state: input.turnState } : {}),
      ...(typeof input.turnOk === "boolean" ? { turn_ok: input.turnOk } : {}),
    };
  }
  if (input.kind === "activity") {
    return {
      source_thread_id: input.threadId,
      association: input.verified ? "bound" : "unbound",
      entry_kind: "activity",
      delivery: input.verified ? "shown" : "unverified",
      ...(input.verified ? {} : occurred),
      ...(input.nativeType ? { native_type: input.nativeType } : {}),
    };
  }
  if (input.kind === "text" && input.id.startsWith("b-src-")) {
    return {
      source_thread_id: input.threadId,
      association: "bound",
      entry_kind: "message",
      delivery: "shown",
      display: "answer",
      ...(input.record ? { fold_note: true } : {}),
    };
  }
  return undefined;
}
