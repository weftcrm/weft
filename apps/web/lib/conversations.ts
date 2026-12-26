// SPDX-License-Identifier: AGPL-3.0-only
// What the inbox of Conversations and Settings > Channels share.
import { CONVERSATIONS_ID, type ConversationStart } from "@weft/core";
import type { Translate } from "../i18n/translate";

export const INBOX_PATH = `/plugins/${CONVERSATIONS_ID}`;
export const CHANNELS_PATH = "/settings/channels";

/**
 * Where the card of a contact opens WhatsApp in Weft: the conversation that is already open, or the
 * first message on a line of the company. Null when the company has no line for this person, and
 * when the contact has no number that the line can write to.
 */
export function whatsappInbox(start: ConversationStart | null): string | null {
  const lines = (start?.channels ?? []).filter(
    ({ channelKind }) => channelKind === "whatsapp_business" || channelKind === "whatsapp_web",
  );
  const thread = lines.find((line) => line.thread)?.thread;
  if (thread) return `${INBOX_PATH}?thread=${thread}#conversation`;
  const closed: readonly unknown[] = ["off", "line", "phone", "web"];
  return start && lines.some((line) => !closed.includes(line.reason))
    ? `${INBOX_PATH}?write=${start.contactId}#conversation`
    : null;
}

/** The three lines Weft creates have a translated name; the others keep the one a person gave. */
export function channelLabelFor(
  t: Translate,
  kind: string,
  lineKey: string,
  fallback: string,
): string {
  if (kind === "email") return t("conversations.channel.email");
  if (kind === "simulated" && lineKey === "sales") return t("conversations.channel.sales");
  if (kind === "simulated" && lineKey === "support") return t("conversations.channel.support");
  return fallback;
}

const INBOX_NOTICES = [
  "verified",
  "linked",
  "cleared",
  "restored",
  "changed",
  "uncertain",
  "sent",
  "deduplicated",
  "invalid",
  "error",
  "unavailable",
] as const;
export type InboxNotice = (typeof INBOX_NOTICES)[number];

const CHANNEL_NOTICES = [
  "received",
  "mail_saved",
  "line_saved",
  "template_saved",
  "sequence_saved",
  "sequence_enrolled",
  "sequence_paused",
  "sequence_resumed",
  "sequence_canceled",
  "sequence_sent",
  "sequence_idle",
  "manual_only",
  "channel_missing",
  "channel_updated",
  "wait_rule_saved",
  "invalid",
  "error",
  "unavailable",
] as const;
export type ChannelNotice = (typeof CHANNEL_NOTICES)[number];

/** Only a known notice of the address becomes a text of the page. */
export function inboxNotice(value: unknown): InboxNotice | undefined {
  return INBOX_NOTICES.find((notice) => notice === value);
}
export function channelNotice(value: unknown): ChannelNotice | undefined {
  return CHANNEL_NOTICES.find((notice) => notice === value);
}
