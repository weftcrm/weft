// SPDX-License-Identifier: AGPL-3.0-only
// Conversations core service (S83): channels/lines, filtered threads, live
// visibility on restricted text, idempotent outbound replies, text-free
// service alerts, and shared templates / quick replies.
import {
  type ChannelKind,
  type ChannelSendRequest,
  CONVERSATIONS_ID,
  type ConversationTemplate,
  classifyMessageText,
  DEFAULT_SIMULATED_CHANNELS,
  type DeliveryStatus,
  type EnrollmentState,
  type EnrollmentStopReason,
  isChannelKind,
  normalizeLineKey,
  type SequenceDefinition,
  type SequenceDefinitionInput,
  type SequenceTrigger,
  SimulatedChannelAdapter,
  type TemplateKind,
  type ThreadState,
  type ThreadSummary,
  validateClientKey,
  validateSequenceInput,
  validateTemplateInput,
} from "@weft/plugin-conversations";
import { parseAttachment } from "@weft/plugin-email/inbound";
import type { Transport } from "@weft/plugin-email/send";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { asViewer } from "./contacts.ts";
import { withCompany } from "./context.ts";
import { dispatchReply } from "./conversation-mail.ts";
import { performAction } from "./core-actions.ts";
import { failWebReminder, planWebReminders, sendWebReminder, sendWebReply } from "./web-lines.ts";
import { sendWhatsApp, type TemplateInput, type WhatsAppTransport } from "./whatsapp.ts";

export {
  CONVERSATIONS_ID,
  computeStepDueAtLocal,
  DEFAULT_QUICK_REPLIES,
  DEFAULT_SIMULATED_CHANNELS,
  DEFAULT_UNANSWERED_MINUTES,
  extractTemplateVariables,
  renderTemplate,
  sequenceStepClientKey,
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
  readonly webFailure?: string;
  readonly media?: boolean;
  readonly id: string;
  readonly direction: "inbound" | "outbound";
  readonly authorId: string | null;
  readonly externalId: string | null;
  readonly clientKey: string | null;
  readonly deliveryStatus: DeliveryStatus;
  readonly body: string;
  readonly attachmentFileId: string | null;
  readonly attachments: readonly { readonly id: string; readonly displayName: string }[];
  readonly skipped?: readonly number[];
  readonly mailAttachment?: { name: string; data: string };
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
  readonly queue?: {
    account: string | null;
    phone: string | null;
    conflict?: boolean;
    reviewed?: boolean;
    cover?: boolean;
    unverified?: boolean;
    available: boolean;
    mine: boolean;
    manager: boolean;
    withinWindow: boolean;
    linked: boolean;
    operators: string[] | null;
    contacts: { id: string; name: string }[];
  };
  readonly verified?: boolean;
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
  for (const ch of DEFAULT_SIMULATED_CHANNELS) {
    await performAction(pool, {
      companyId: company,
      actor,
      via: "web",
      action: "core.conversations.channel.saved@1",
      target: { kind: "user", id: actor.id },
      input: [ch.kind, ch.lineKey, ch.label],
    });
  }
  return listConversationChannels(pool, company, actor);
}

/**
 * An active line that reaches real people. Weft writes such a key when a person connects a mailbox
 * or a number. A simulated line has a plain name, and so has one that came with old messages.
 */
export function isConnectedLine(line: ConversationChannelRow): boolean {
  return line.active && /^(?:mail|wa|web)_[0-9a-f]{32}$/.test(line.lineKey);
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
    label: input.label ?? "uncertain",
  });
  return performAction<ReceiveMessageResult>(pool, {
    companyId: company,
    actor,
    via: "web",
    action: "core.conversations.message.received@1",
    target: { kind: "user", id: actor.id },
    input: [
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
    readonly mailAttachment?: { name: string; data: string };
    readonly transport?: Transport;
    readonly whatsappUpload?: { name: string; bytes: Buffer };
    readonly whatsappTransport?: WhatsAppTransport;
    readonly approvedTemplate?: TemplateInput;
    /** Called once the reply is recorded. A failure before this sent nothing. */
    readonly recorded?: () => void;
  },
): Promise<SendMessageResult> {
  const threadId = optionalUuid(input.threadId, "threadId");
  if (!threadId) throw new RangeError("Invalid threadId");
  const clientKey = validateClientKey(input.clientKey);
  const body = input.body.trim();
  if (body.length === 0 || body.length > 10_000) throw new RangeError("Invalid reply body");
  const attachment = input.mailAttachment ? parseAttachment(input.mailAttachment) : undefined;
  const result = await performAction<SendMessageResult>(pool, {
    companyId: company,
    actor,
    via: "web",
    action: "core.conversations.message.sent@1",
    target: { kind: "user", id: actor.id },
    input: [threadId, clientKey, body, optionalUuid(input.attachmentFileId, "attachmentFileId")],
  });
  input.recorded?.();
  if (result.deduplicated || result.deliveryStatus !== "queued") return result;
  const status =
    (await sendWebReply(
      { business: pool, companyId: company, actor },
      result.messageId,
      input.whatsappTransport,
      !!(input.approvedTemplate || input.whatsappUpload || input.mailAttachment),
    )) ??
    (await sendWhatsApp(
      { business: pool, companyId: company, actor },
      result.messageId,
      input.approvedTemplate,
      input.whatsappUpload,
      input.whatsappTransport,
    )) ??
    (await dispatchReply(
      { business: pool, companyId: company, actor },
      result.messageId,
      attachment,
      input.transport,
    ));
  return status ? { ...result, deliveryStatus: status } : result;
}

/**
 * Sends again, as the person's own message, a reply that did not leave because
 * the contact passed to them first. Its key names that reply, so it goes once.
 */
export async function sendConversationReplyAgain(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: { readonly threadId: string; readonly messageId: string } & Pick<
    Parameters<typeof sendConversationReply>[3],
    "transport" | "whatsappTransport"
  >,
): Promise<SendMessageResult> {
  const { messageId, ...rest } = input;
  const thread = await readConversationThread(pool, company, actor, input.threadId);
  const message = thread?.messages.find(({ id }) => id === messageId);
  if (!message || !canSendAgain(message)) throw new RangeError("Invalid reply");
  return sendConversationReply(pool, company, actor, {
    ...rest,
    clientKey: `again:${message.id}`,
    body: message.body,
    ...(message.attachmentFileId ? { attachmentFileId: message.attachmentFileId } : {}),
  });
}

/**
 * An ordinary reply the hand-over of its contact stopped. A quote letter and a
 * reminder have their own way to leave again; the text of an approved template
 * is only its name and language.
 */
export function canSendAgain(message: ConversationMessageRow): boolean {
  return (
    message.webFailure === "handed_over" &&
    !/^(quote-letter|reminder):/.test(message.clientKey ?? "") &&
    !/^\w{1,128} \([\w-]{2,16}\)$/.test(message.body)
  );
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
  const id = await performAction<string>(pool, {
    companyId: company,
    actor,
    via: "web",
    action: "core.conversations.template.saved@1",
    target: { kind: "user", id: actor.id },
    input: [
      checked.kind,
      checked.slug,
      checked.title,
      checked.body,
      [...checked.variables],
      [...checked.channels],
    ],
  });
  return { id, template: { ...checked, id } };
}

// --- S94: Sequences, pause/resume, channel availability, and unanswered wait rules ---

export interface ConversationSequenceRow {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  readonly triggerKind: SequenceTrigger;
  readonly channelKind: ChannelKind;
  readonly lineKey: string;
  readonly triggerFilter?: SequenceDefinitionInput["triggerFilter"];
  readonly stepCount: number;
  readonly active: boolean;
}

export interface ConversationEnrollmentRow {
  readonly id: string;
  readonly sequenceId: string;
  readonly sequenceName: string;
  readonly contactId: string;
  readonly contactName: string;
  readonly threadId: string | null;
  readonly channelKind: ChannelKind;
  readonly lineKey: string;
  readonly triggerKind: SequenceTrigger;
  readonly activityId: string | null;
  readonly afterSalesId: string | null;
  readonly anchorAt: string | null;
  readonly state: EnrollmentState;
  readonly stopReason: EnrollmentStopReason | null;
  readonly currentStep: number;
  readonly totalSteps: number;
  readonly nextDueAt: string | null;
  readonly lastSentAt: string | null;
  readonly lastError: string | null;
  readonly uncertainStep: number | null;
  readonly revision: string;
}

export interface ConversationEnrollmentChangeResult {
  readonly changed: boolean;
  readonly reason?: string;
  readonly state: EnrollmentState;
  readonly currentStep?: number;
  readonly nextDueAt?: string | null;
  readonly revision: string;
}

export interface ConversationSequenceRunSummary {
  readonly sent: number;
  readonly stoppedReply: number;
  readonly channelMissing: number;
  readonly stoppedAccess: number;
  readonly stoppedActivity?: number;
  readonly stoppedDuplicate?: number;
  readonly uncertainBlocked: number;
  readonly unansweredAlerted: number;
  readonly reminders?: number;
}

export interface ConversationWaitRule {
  readonly unansweredMinutes: number;
  readonly enabled: boolean;
}

export async function setConversationChannelActive(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: { readonly kind: ChannelKind; readonly lineKey: string; readonly active: boolean },
): Promise<boolean> {
  if (!isChannelKind(input.kind)) throw new RangeError("Invalid channel kind");
  const lineKey = normalizeLineKey(input.lineKey);
  return performAction<boolean>(pool, {
    companyId: company,
    actor,
    via: "web",
    action: "core.conversations.channel.toggled@1",
    target: { kind: "user", id: actor.id },
    input: [input.kind, lineKey, Boolean(input.active)],
  });
}

export async function saveConversationSequence(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: SequenceDefinitionInput,
): Promise<{ id: string; sequence: SequenceDefinition }> {
  const checked = validateSequenceInput(input);
  const id = await performAction<string>(pool, {
    companyId: company,
    actor,
    via: "web",
    action: "core.conversations.sequence.saved@1",
    target: { kind: "user", id: actor.id },
    input: [
      checked.slug,
      checked.name,
      checked.triggerKind,
      checked.channelKind,
      checked.lineKey,
      JSON.stringify(checked.steps),
      checked.active,
      checked.triggerFilter ?? null,
    ],
  });
  return { id, sequence: { ...checked, id } };
}

export async function listConversationSequences(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
): Promise<ConversationSequenceRow[]> {
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{
      id: string;
      slug: string;
      name: string;
      trigger_kind: SequenceTrigger;
      channel_kind: ChannelKind;
      line_key: string;
      trigger_filter: SequenceDefinitionInput["triggerFilter"] | null;
      step_count: number;
      active: boolean;
    }>("select * from weft.conversation_sequences_list()");
    return rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      triggerKind: row.trigger_kind,
      channelKind: row.channel_kind,
      lineKey: row.line_key,
      ...(row.trigger_filter ? { triggerFilter: row.trigger_filter } : {}),
      stepCount: row.step_count,
      active: row.active,
    }));
  });
}

export async function enrollConversationSequence(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: {
    readonly sequenceId: string;
    readonly contactId: string;
    readonly threadId?: string;
    readonly intentId: string;
    readonly triggerKind?: "manual";
    readonly activityId?: string;
    readonly startAt?: string;
  },
): Promise<string> {
  const sequenceId = optionalUuid(input.sequenceId, "sequenceId");
  const contactId = optionalUuid(input.contactId, "contactId");
  if (!sequenceId || !contactId) throw new RangeError("Invalid sequenceId or contactId");
  if (
    input.activityId != null ||
    (input.triggerKind !== undefined && input.triggerKind !== "manual")
  )
    throw new RangeError("Only manual enrollment is supported");
  const intentId = optionalUuid(input.intentId, "intentId");
  if (!intentId) throw new RangeError("Missing enrollment intent");
  const startAt = input.startAt ?? null;
  if (startAt !== null && !Number.isFinite(Date.parse(startAt))) {
    throw new RangeError("Invalid startAt");
  }
  return performAction<string>(pool, {
    companyId: company,
    actor,
    via: "web",
    action: "core.conversations.sequence.enrolled@1",
    target: { kind: "user", id: actor.id },
    input: [
      sequenceId,
      contactId,
      optionalUuid(input.threadId, "threadId"),
      optionalUuid(input.activityId, "activityId"),
      startAt,
      intentId,
    ],
  });
}

export async function changeConversationEnrollment(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: {
    readonly enrollmentId: string;
    readonly op: "pause" | "resume" | "cancel";
    readonly expectedRevision?: string;
    readonly nowIso?: string;
  },
): Promise<ConversationEnrollmentChangeResult> {
  const enrollmentId = optionalUuid(input.enrollmentId, "enrollmentId");
  if (!enrollmentId) throw new RangeError("Invalid enrollmentId");
  if (input.op !== "pause" && input.op !== "resume" && input.op !== "cancel") {
    throw new RangeError("Invalid enrollment operation");
  }
  const nowIso = input.nowIso ?? null;
  if (nowIso !== null && !Number.isFinite(Date.parse(nowIso))) {
    throw new RangeError("Invalid nowIso");
  }
  return performAction<ConversationEnrollmentChangeResult>(pool, {
    companyId: company,
    actor,
    via: "web",
    action: "core.conversations.sequence.changed@1",
    target: { kind: "user", id: actor.id },
    input: [
      enrollmentId,
      input.op,
      optionalUuid(input.expectedRevision, "expectedRevision"),
      nowIso,
    ],
  });
}

export async function listConversationEnrollments(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  filter: { readonly contactId?: string } = {},
): Promise<ConversationEnrollmentRow[]> {
  const contactId = optionalUuid(filter.contactId, "contactId");
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{
      id: string;
      sequence_id: string;
      sequence_name: string;
      contact_id: string;
      contact_name: string;
      thread_id: string | null;
      channel_kind: ChannelKind;
      line_key: string;
      trigger_kind: SequenceTrigger;
      activity_id: string | null;
      after_sales_id: string | null;
      anchor_at: Date | null;
      state: EnrollmentState;
      stop_reason: EnrollmentStopReason | null;
      current_step: number;
      total_steps: number;
      next_due_at: Date | null;
      last_sent_at: Date | null;
      last_error: string | null;
      uncertain_step: number | null;
      revision: string;
    }>("select * from weft.conversation_sequence_enrollments_list($1)", [contactId]);
    return rows.map((row) => ({
      id: row.id,
      sequenceId: row.sequence_id,
      sequenceName: row.sequence_name,
      contactId: row.contact_id,
      contactName: row.contact_name,
      threadId: row.thread_id,
      channelKind: row.channel_kind,
      lineKey: row.line_key,
      triggerKind: row.trigger_kind,
      activityId: row.activity_id,
      afterSalesId: row.after_sales_id,
      anchorAt: row.anchor_at ? row.anchor_at.toISOString() : null,
      state: row.state,
      stopReason: row.stop_reason,
      currentStep: row.current_step,
      totalSteps: row.total_steps,
      nextDueAt: row.next_due_at ? row.next_due_at.toISOString() : null,
      lastSentAt: row.last_sent_at ? row.last_sent_at.toISOString() : null,
      lastError: row.last_error,
      uncertainStep: row.uncertain_step,
      revision: row.revision,
    }));
  });
}

export async function readConversationWaitRule(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
): Promise<ConversationWaitRule> {
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{ rule: ConversationWaitRule }>(
      "select weft.conversation_wait_rule_read() as rule",
    );
    return rows[0]?.rule ?? { unansweredMinutes: 10, enabled: true };
  });
}

export async function saveConversationWaitRule(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
  input: ConversationWaitRule,
): Promise<ConversationWaitRule> {
  if (
    !Number.isSafeInteger(input.unansweredMinutes) ||
    input.unansweredMinutes < 1 ||
    input.unansweredMinutes > 10_080
  ) {
    throw new RangeError("Invalid unansweredMinutes");
  }
  return performAction<ConversationWaitRule>(pool, {
    companyId: company,
    actor,
    via: "web",
    action: "core.conversations.wait_rule.saved@1",
    target: { kind: "user", id: actor.id },
    input: [input.unansweredMinutes, Boolean(input.enabled)],
  });
}

type PreparedPass = ConversationSequenceRunSummary & {
  deliveries?: (ChannelSendRequest & { id: string; kind: ChannelKind; lineKey: string })[];
  web?: { id: string; line: string }[];
};

// The simulator has no network effects. Keep locks through send and receipt,
// so an interrupted transaction can safely retry the same immutable step.
async function deliver(
  client: pg.PoolClient,
  pass: PreparedPass,
  via: "web" | "worker",
): Promise<ConversationSequenceRunSummary> {
  const { deliveries = [], web: _web, ...summary } = pass;
  for (const { id, kind, lineKey, ...request } of deliveries) {
    const identity = DEFAULT_SIMULATED_CHANNELS.find(
      (line) => line.kind === kind && line.lineKey === lineKey,
    );
    if (!identity) throw new Error("Missing simulated adapter");
    const adapter = new SimulatedChannelAdapter(identity);
    const result = await adapter.send(request);
    if (result.status !== "sent" || !result.externalId)
      throw new Error("Missing simulated receipt");
    await client.query(
      via === "web"
        ? "select weft.conversation_sequence_receipt($1,$2)"
        : "select weft.conversation_sequence_worker_receipt($1,$2)",
      [id, `${result.externalId}:${request.clientKey}`],
    );
  }
  return summary;
}

/** Owner-triggered pass for the owner's own simulated deliveries. */
export async function runConversationSequencesNow(
  pool: pg.Pool,
  company: string,
  actor: PersonActor,
): Promise<ConversationSequenceRunSummary> {
  return asViewer(pool, company, actor, async (client) => {
    const { rows } = await client.query<{ summary: PreparedPass }>(
      "select weft.conversation_sequences_run_now() as summary",
    );
    return deliver(client, rows[0]!.summary, "web");
  });
}

/** Pause between two reminders of one WhatsApp Web line, inside its limits. */
export const WEB_REMINDER_PAUSE_MS = 3000;

/**
 * Worker pass (weft_jobs): runs due sequence steps and unanswered wait alerts.
 * Reminder planning after a settings change runs first, in short batches.
 * WhatsApp Web reminders are queued in the pass and sent one by one after it
 * commits, each with its own claim, with a pause between two of one line.
 */
export async function runConversationSequences(
  pool: pg.Pool,
  company: string,
  nowIso?: string,
  whatsappTransport?: WhatsAppTransport,
  { pauseMs = WEB_REMINDER_PAUSE_MS }: { pauseMs?: number } = {},
): Promise<ConversationSequenceRunSummary> {
  let web: { id: string; line: string }[] = [];
  const planning = await withCompany(
    pool,
    company,
    async (client) =>
      (
        await client.query<{ plan: boolean }>(
          "select to_regprocedure('weft.web_reminder_plan_batch(integer)') is not null as plan",
        )
      ).rows[0]?.plan === true,
  );
  if (planning) await planWebReminders(pool, company);
  const summary = await withCompany(pool, company, async (client) => {
    const { rows } = await client.query<{ ready: boolean }>(
      "select to_regprocedure('weft.conversation_sequences_run_internal(timestamp with time zone)') is not null as ready",
    );
    if (!rows[0]?.ready) {
      return {
        sent: 0,
        stoppedReply: 0,
        channelMissing: 0,
        stoppedAccess: 0,
        uncertainBlocked: 0,
        unansweredAlerted: 0,
      };
    }
    const run = await client.query<{ summary: PreparedPass }>(
      "select weft.conversation_sequences_run_internal($1) as summary",
      [nowIso ?? null],
    );
    web = run.rows[0]!.summary.web ?? [];
    return deliver(client, run.rows[0]!.summary, "worker");
  });
  let reminders = 0;
  const last = new Map<string, number>();
  for (const { id, line } of [...web].sort((a, b) => a.line.localeCompare(b.line))) {
    const wait = (last.get(line) ?? Number.NEGATIVE_INFINITY) + pauseMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    // One reminder that fails, for any reason, never stops the others.
    try {
      if ((await sendWebReminder(pool, company, id, whatsappTransport)) === "sent") reminders++;
    } catch {
      await failWebReminder(pool, company, id).catch(() => undefined);
    }
    last.set(line, Date.now());
  }
  return web.length ? { ...summary, reminders } : summary;
}
