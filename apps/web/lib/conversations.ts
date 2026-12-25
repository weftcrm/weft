// SPDX-License-Identifier: AGPL-3.0-only
// What the inbox of Conversations and Settings > Channels share.
import { CONVERSATIONS_ID } from "@weft/core";
import type { Translate } from "../i18n/translate";

export const INBOX_PATH = `/plugins/${CONVERSATIONS_ID}`;
export const CHANNELS_PATH = "/settings/channels";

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
