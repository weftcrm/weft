// SPDX-License-Identifier: AGPL-3.0-only
// Thread models, local free-text restriction rules, filtering, and text-free
// service alert builders for Conversations (S83).

import type { ChannelKind, DeliveryStatus } from "./channel.ts";

export const THREAD_STATES = Object.freeze(["open", "closed", "archived"] as const);
export type ThreadState = (typeof THREAD_STATES)[number];

export const MESSAGE_DIRECTIONS = Object.freeze(["inbound", "outbound"] as const);
export type MessageDirection = (typeof MESSAGE_DIRECTIONS)[number];

export const KNOWN_MESSAGE_ORIGINS = Object.freeze([
  "email",
  "whatsapp",
  "chat",
  "note",
  "activity",
  "transcript",
  "memory",
  "record",
  "plugin",
] as const);

export interface TextClassificationInput {
  readonly origin?: string | null;
  readonly label?: string | null;
}

export interface TextClassification {
  readonly origin: string;
  readonly label: string;
  readonly restricted: boolean;
}

const TOKEN_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;

/**
 * Local deterministic classification rule for free text (no external LLM).
 * Any health source, uncertain label, or unrecognized origin defaults to
 * restricted so only authorized assignees of the linked subjects can read it
 * until explicitly reclassified with a recorded reason.
 */
export function classifyMessageText(input: TextClassificationInput): TextClassification {
  const rawOrigin = typeof input.origin === "string" ? input.origin.trim().toLowerCase() : "";
  const rawLabel = typeof input.label === "string" ? input.label.trim().toLowerCase() : "";
  const origin = TOKEN_PATTERN.test(rawOrigin) ? rawOrigin : "unknown";
  const label = TOKEN_PATTERN.test(rawLabel) ? rawLabel : "uncertain";
  const knownOrigin = (KNOWN_MESSAGE_ORIGINS as readonly string[]).includes(origin);
  const restricted = !knownOrigin || label !== "operational";
  return Object.freeze({ origin, label, restricted });
}

export interface ServiceAlert {
  readonly threadId: string;
  readonly unreadCount: number;
  readonly href: string;
}

/**
 * Builds a service notification payload containing only a link and count.
 * Customer message text, names, and excerpts are strictly excluded.
 */
export function buildServiceAlert(threadId: string, unreadCount: number): ServiceAlert {
  if (!Number.isSafeInteger(unreadCount) || unreadCount < 1) {
    throw new RangeError("unreadCount must be a positive integer");
  }
  const safeId = encodeURIComponent(threadId.trim());
  return Object.freeze({
    threadId: threadId.trim(),
    unreadCount,
    href: `/plugins/com.weft.conversations?thread=${safeId}`,
  });
}

export interface ThreadSummary {
  readonly id: string;
  readonly channelKind: ChannelKind;
  readonly lineKey: string;
  readonly channelLabel: string;
  readonly contactId: string | null;
  readonly contactName: string | null;
  readonly subject: string | null;
  readonly state: ThreadState;
  readonly awaitingReply: boolean;
  readonly lastMessageAt: string;
  readonly lastDirection: MessageDirection | null;
  readonly lastDeliveryStatus: DeliveryStatus | null;
  readonly hasRestrictedMessages: boolean;
}

export interface ThreadFilter {
  readonly channelKind?: ChannelKind | "all";
  readonly lineKey?: string | "all";
  readonly state?: ThreadState | "all";
  readonly awaitingReply?: boolean;
  readonly contactId?: string;
}

export function filterThreads<T extends ThreadSummary>(
  threads: readonly T[],
  filter: ThreadFilter,
): T[] {
  return threads.filter((thread) => {
    if (
      filter.channelKind &&
      filter.channelKind !== "all" &&
      thread.channelKind !== filter.channelKind
    ) {
      return false;
    }
    if (filter.lineKey && filter.lineKey !== "all" && thread.lineKey !== filter.lineKey) {
      return false;
    }
    if (filter.state && filter.state !== "all" && thread.state !== filter.state) {
      return false;
    }
    if (filter.awaitingReply !== undefined && thread.awaitingReply !== filter.awaitingReply) {
      return false;
    }
    if (filter.contactId && thread.contactId !== filter.contactId) {
      return false;
    }
    return true;
  });
}

export function sortThreads<
  T extends Pick<ThreadSummary, "id" | "lastMessageAt" | "awaitingReply">,
>(threads: readonly T[]): T[] {
  return [...threads].sort((a, b) => {
    if (a.awaitingReply !== b.awaitingReply) return a.awaitingReply ? -1 : 1;
    if (a.lastMessageAt !== b.lastMessageAt) return a.lastMessageAt > b.lastMessageAt ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}
