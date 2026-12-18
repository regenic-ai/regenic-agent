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
  entry_kind: "message" | "activity";
  delivery: "shown" | "unverified";
}

/** Typed fields for one stored source entry. Ordinary chat bubbles have none. */
export function projectEntry(input: {
  id: string;
  kind: string;
  body: string;
  threadId: string | null;
  verified: boolean;
}): EntryProjection | undefined {
  if (input.kind === "source") {
    return {
      source_thread_id: input.threadId,
      association: "unbound",
      entry_kind: "message",
      delivery: "unverified",
    };
  }
  if (input.kind === "activity") {
    return {
      source_thread_id: input.threadId,
      association: input.verified ? "bound" : "unbound",
      entry_kind: "activity",
      delivery: input.verified ? "shown" : "unverified",
    };
  }
  if (input.kind === "text" && input.id.startsWith("b-src-")) {
    return {
      source_thread_id: input.threadId,
      association: "bound",
      entry_kind: "message",
      delivery: "shown",
    };
  }
  return undefined;
}
