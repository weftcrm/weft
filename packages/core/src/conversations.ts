// SPDX-License-Identifier: AGPL-3.0-only
// Conversations core service (S83): channels/lines, filtered threads, live
// visibility on restricted text, idempotent outbound replies, text-free
// service alerts, and shared templates / quick replies.
import {
  type ChannelKind,
  CONVERSATIONS_ID,
  type ConversationTemplate,
  classifyMessageText,
  DEFAULT_SIMULATED_CHANNELS,
  type DeliveryStatus,
  isChannelKind,
  normalizeLineKey,
  type TemplateKind,
  type ThreadState,
  type ThreadSummary,
  validateClientKey,
  validateTemplateInput,
} from "@weft/plugin-conversations";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";

export {
  CONVERSATIONS_ID,
  DEFAULT_QUICK_REPLIES,
  DEFAULT_SIMULATED_CHANNELS,
  extractTemplateVariables,
  renderTemplate,
} from "@weft/plugin-conversations";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_SIZE = 50;

export interface ConversationChannelRow {
  readonly id: string;
  readonly kind: ChannelKind;
  readonly lineKey: string;
  readonly label: string;
  readonly active: boolean;
}

export interface ConversationMessageRow {
  readonly id: string;
  readonly direction: "inbound" | "outbound";
  readonly authorId: string | null;
  readonly externalId: string | null;
  readonly clientKey: string | null;
  readonly deliveryStatus: DeliveryStatus;
  readonly body: string;
  readonly attachmentFileId: string | null;
  readonly origin: string;
  readonly label: string;
  readonly restricted: boolean;
  readonly imported: boolean;
  readonly sentAt: string;
}

export interface CrossSiteDuplicateNotice {
  readonly exists: true;
  readonly siteName: string | null;
  readonly assigneeName: string | null;
}

export interface ConversationThreadDetail {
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
  readonly messages: readonly ConversationMessageRow[];
  readonly hiddenRestrictedCount: number;
  readonly crossSiteDuplicate: CrossSiteDuplicateNotice | null;
}

export interface ConversationAlertRow {
  readonly id: string;
  readonly threadId: string;
  readonly unreadCount: number;
  readonly createdAt: string;
  readonly href: string;
}

export interface ReceiveMessageInput {
  readonly kind: ChannelKind;
  readonly lineKey: string;
  readonly externalId?: string;
  readonly peerName?: string;
  readonly peerAddress?: string;
  readonly peerPhone?: string;
  readonly subject?: string;
  readonly body: string;
  readonly contactId?: string;
  readonly origin?: string;
  readonly label?: string;
  readonly attachmentFileId?: string;
}

export interface ReceiveMessageResult {
  readonly threadId: string;
  readonly messageId: string;
  readonly deduplicated: boolean;
  readonly restricted: boolean;
  readonly crossSiteDuplicate: CrossSiteDuplicateNotice | null;
}

export interface SendMessageResult {
  readonly messageId: string;
  readonly deduplicated: boolean;
  readonly deliveryStatus: DeliveryStatus;
}

function optionalUuid(value: string | undefined, field: string): string | null {
  if (value === undefined || value === "") return null;
  if (!UUID.test(value)) throw new RangeError(`Invalid ${field}`);
  return value.toLowerCase();
}

export async function ensureDefaultConversationChannels(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
): Promise<ConversationChannelRow[]> {
  return asViewer(pool, company, actor, async (client) => {
    for (const ch of DEFAULT_SIMULATED_CHANNELS) {
      await client.query("select weft.conversation_channel_upsert($1, $2, $3)", [
        ch.kind,
        ch.lineKey,
        ch.label,
      ]);
    }
    const { rows } = await client.query<{
      id: string;
      kind: ChannelKind;
      line_key: string;
      label: string;
      active: boolean;
    }>("select * from weft.conversation_channels_list()");
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      lineKey: row.line_key,
      label: row.label,
      active: row.active,
    }));
  });
}

export async function listConversationChannels(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
): Promise<ConversationChannelRow[]> {
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{
      id: string;
      kind: ChannelKind;
      line_key: string;
      label: string;
      active: boolean;
    }>("select * from weft.conversation_channels_list()");
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      lineKey: row.line_key,
      label: row.label,
      active: row.active,
    }));
  });
}

export async function listConversationThreads(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  filter: {
    kind?: ChannelKind;
    lineKey?: string;
    state?: ThreadState;
    contactId?: string;
    page?: number;
  } = {},
): Promise<{ rows: ThreadSummary[]; hasNext: boolean }> {
  const page = filter.page ?? 1;
  if (!Number.isSafeInteger(page) || page < 1 || page > 9_999_999) {
    throw new RangeError("Invalid conversations page");
  }
  const kind = filter.kind && isChannelKind(filter.kind) ? filter.kind : null;
  const lineKey = filter.lineKey ? normalizeLineKey(filter.lineKey) : null;
  const state = filter.state ?? null;
  const contactId = optionalUuid(filter.contactId, "contactId");
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{
      id: string;
      channel_kind: ChannelKind;
      line_key: string;
      channel_label: string;
      contact_id: string | null;
      contact_name: string | null;
      subject: string | null;
      state: ThreadState;
      awaiting_reply: boolean;
      last_message_at: Date;
      last_direction: "inbound" | "outbound" | null;
      last_delivery_status: DeliveryStatus | null;
      has_restricted: boolean;
    }>("select * from weft.conversation_threads_list($1, $2, $3, $4, $5)", [
      kind,
      lineKey,
      state,
      contactId,
      (page - 1) * PAGE_SIZE,
    ]);
    return {
      rows: rows.slice(0, PAGE_SIZE).map((r) => ({
        id: r.id,
        channelKind: r.channel_kind,
        lineKey: r.line_key,
        channelLabel: r.channel_label,
        contactId: r.contact_id,
        contactName: r.contact_name,
        subject: r.subject,
        state: r.state,
        awaitingReply: r.awaiting_reply,
        lastMessageAt: r.last_message_at.toISOString(),
        lastDirection: r.last_direction,
        lastDeliveryStatus: r.last_delivery_status,
        hasRestrictedMessages: r.has_restricted,
      })),
      hasNext: rows.length > PAGE_SIZE,
    };
  });
}

export async function readConversationThread(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  threadId: string,
): Promise<ConversationThreadDetail | null> {
  const id = optionalUuid(threadId, "threadId");
  if (!id) return null;
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{ thread: ConversationThreadDetail | null }>(
      "select weft.conversation_thread_read($1) as thread",
      [id],
    );
    return rows[0]?.thread ?? null;
  });
}

export async function receiveConversationMessage(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: ReceiveMessageInput,
): Promise<ReceiveMessageResult> {
  if (!isChannelKind(input.kind)) throw new RangeError("Invalid channel kind");
  const lineKey = normalizeLineKey(input.lineKey);
  const body = input.body.trim();
  if (body.length === 0 || body.length > 10_000) throw new RangeError("Invalid message body");
  const classification = classifyMessageText({
    origin: input.origin ?? (input.kind === "email" ? "email" : "whatsapp"),
    label: input.label ?? "operational",
  });
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{ result: ReceiveMessageResult }>(
      "select weft.conversation_message_receive($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as result",
      [
        input.kind,
        lineKey,
        input.externalId?.trim() || null,
        input.peerName?.trim() || null,
        input.peerAddress?.trim() || null,
        input.peerPhone?.trim() || null,
        input.subject?.trim() || null,
        body,
        optionalUuid(input.contactId, "contactId"),
        classification.origin,
        classification.label,
        optionalUuid(input.attachmentFileId, "attachmentFileId"),
      ],
    );
    const result = rows[0]?.result;
    if (!result) throw new Error("Missing receive result");
    return result;
  });
}

export async function sendConversationReply(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: {
    readonly threadId: string;
    readonly clientKey: string;
    readonly body: string;
    readonly attachmentFileId?: string;
  },
): Promise<SendMessageResult> {
  const threadId = optionalUuid(input.threadId, "threadId");
  if (!threadId) throw new RangeError("Invalid threadId");
  const clientKey = validateClientKey(input.clientKey);
  const body = input.body.trim();
  if (body.length === 0 || body.length > 10_000) throw new RangeError("Invalid reply body");
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{ result: SendMessageResult }>(
      "select weft.conversation_message_send($1,$2,$3,$4) as result",
      [threadId, clientKey, body, optionalUuid(input.attachmentFileId, "attachmentFileId")],
    );
    const result = rows[0]?.result;
    if (!result) throw new Error("Missing send result");
    return result;
  });
}

export async function listConversationAlerts(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
): Promise<ConversationAlertRow[]> {
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{
      id: string;
      thread_id: string;
      unread_count: number;
      created_at: Date;
    }>("select * from weft.conversation_alerts_list()");
    return rows.map((row) => ({
      id: row.id,
      threadId: row.thread_id,
      unreadCount: row.unread_count,
      createdAt: row.created_at.toISOString(),
      href: `/plugins/${CONVERSATIONS_ID}?thread=${encodeURIComponent(row.thread_id)}`,
    }));
  });
}

export async function listConversationTemplates(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  filter: { kind?: TemplateKind; channel?: ChannelKind } = {},
): Promise<ConversationTemplate[]> {
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{
      id: string;
      kind: TemplateKind;
      slug: string;
      title: string;
      body: string;
      variables: string[];
      channels: ChannelKind[];
    }>("select * from weft.conversation_templates_list($1, $2)", [
      filter.kind ?? null,
      filter.channel ?? null,
    ]);
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      slug: row.slug,
      title: row.title,
      body: row.body,
      variables: row.variables,
      channels: row.channels,
    }));
  });
}

export async function saveConversationTemplate(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: {
    readonly kind: TemplateKind;
    readonly slug: string;
    readonly title: string;
    readonly body: string;
    readonly channels?: readonly ChannelKind[];
  },
): Promise<{ id: string; template: ConversationTemplate }> {
  const checked = validateTemplateInput(input);
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      "select weft.conversation_template_save($1,$2,$3,$4,$5,$6) as id",
      [
        checked.kind,
        checked.slug,
        checked.title,
        checked.body,
        [...checked.variables],
        [...checked.channels],
      ],
    );
    const id = rows[0]?.id;
    if (!id) throw new Error("Missing template id");
    return { id, template: { ...checked, id } };
  });
}
