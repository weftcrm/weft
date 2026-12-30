// SPDX-License-Identifier: AGPL-3.0-only
// Controlled S60 historical import adapter for Conversations (S83).
// Preserves original author, timestamp, channel line, delivery status, and
// local text-restriction rules while emitting zero alerts or outbound effects.
import {
  type ChannelKind,
  classifyMessageText,
  type DeliveryStatus,
  type EnrollmentState,
  isChannelKind,
  isEnrollmentState,
  normalizeLineKey,
  type SequenceStepInput,
  type SequenceTrigger,
  type ThreadState,
  validateSequenceInput,
} from "@weft/plugin-conversations";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { type AttachmentImport, handleOriginalError, writeOriginal } from "./assets.ts";
import { validateSourceTable, writtenSourceKey } from "./map.ts";
import {
  hashImportToken,
  ImportInputError,
  type ImportSessionCredentials,
  validateImportUuid,
} from "./session.ts";

export interface ConversationImport {
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly channelKind: ChannelKind;
  readonly lineKey: string;
  readonly channelLabel?: string;
  readonly externalThreadId?: string;
  readonly externalId?: string;
  readonly direction: "inbound" | "outbound";
  readonly deliveryStatus?: DeliveryStatus;
  readonly threadState?: ThreadState;
  readonly contactId?: string;
  readonly authorId?: string;
  readonly peerName?: string;
  readonly peerAddress?: string;
  readonly peerPhone?: string;
  readonly subject?: string;
  readonly body: string;
  readonly attachments?: readonly AttachmentImport[];
  readonly sentAt: string;
  readonly origin?: string;
  readonly label?: string;
}

export type ConversationImportReceipt =
  | {
      readonly outcome: "applied";
      readonly targetId: string;
      readonly threadId: string;
      readonly receiptId: string;
    }
  | { readonly outcome: "skipped"; readonly targetId: string; readonly receiptId: string }
  | { readonly outcome: "conflict" };

// Throw through asViewer so even an ordinary conflict rolls back earlier files.
class ConversationConflict extends Error {}

export async function importConversation(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: ConversationImport,
): Promise<ConversationImportReceipt> {
  if (!isChannelKind(input.channelKind)) {
    throw new ImportInputError("channelKind", "unsupported channel kind");
  }
  const lineKey = normalizeLineKey(input.lineKey);
  const originals = input.attachments ?? [];
  if (
    typeof input.body !== "string" ||
    (!input.body.length && !originals.length) ||
    input.body.length > 10_000
  ) {
    throw new ImportInputError("body", "expected text or attachments, at most 10000 characters");
  }
  if (!Number.isFinite(Date.parse(input.sentAt))) {
    throw new ImportInputError("sentAt", "expected an ISO timestamp");
  }
  const classification = classifyMessageText({
    origin: input.origin ?? (input.channelKind === "email" ? "email" : "whatsapp"),
    label: input.label ?? "uncertain",
  });
  // The address of the other side is an email or a number, as the channel has it.
  const peer = { name: input.peerName, email: input.peerAddress };
  writtenSourceKey(input.sourceKey, { ...peer, phone: input.peerAddress });
  const sourceKey = writtenSourceKey(input.sourceKey, { ...peer, phone: input.peerPhone });
  const row = {
    channelKind: input.channelKind,
    lineKey,
    ...(input.channelLabel ? { channelLabel: input.channelLabel } : {}),
    ...(input.externalThreadId ? { externalThreadId: input.externalThreadId } : {}),
    ...(input.externalId ? { externalId: input.externalId } : {}),
    direction: input.direction,
    ...(input.deliveryStatus ? { deliveryStatus: input.deliveryStatus } : {}),
    threadState: input.threadState ?? "archived",
    ...(input.contactId ? { contactId: validateImportUuid(input.contactId, "contactId") } : {}),
    ...(input.authorId ? { authorId: validateImportUuid(input.authorId, "authorId") } : {}),
    ...(input.peerName ? { peerName: input.peerName } : {}),
    ...(input.peerAddress ? { peerAddress: input.peerAddress } : {}),
    ...(input.peerPhone ? { peerPhone: input.peerPhone } : {}),
    ...(input.subject ? { subject: input.subject } : {}),
    body: input.body,
    sentAt: input.sentAt,
    origin: classification.origin,
    label: classification.label,
  };

  return asViewer(pool, company, person, async (client) => {
    const attachments = [];
    for (const original of originals) {
      const { answer, metadata } = await writeOriginal(client, session, original, "conversations");
      if (answer.outcome === "conflict") throw new ConversationConflict();
      attachments.push(metadata);
    }
    const result = await client.query<{ answer: ConversationImportReceipt }>(
      "select weft.import_conversation($1,$2,$3,$4,$5,$6) as answer",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(input.sourceTable),
        sourceKey,
        JSON.stringify(attachments.length ? { ...row, attachments } : row),
      ],
    );
    const answer = result.rows[0]?.answer;
    if (!answer) throw new Error("Missing conversation import receipt");
    if (answer.outcome === "conflict") throw new ConversationConflict();
    return answer;
  }).catch((error: unknown): ConversationImportReceipt => {
    if (
      error instanceof ConversationConflict ||
      (error instanceof Error && "code" in error && error.code === "P1098")
    )
      return { outcome: "conflict" };
    return handleOriginalError(error);
  });
}

export interface ConversationSequenceImport {
  readonly sourceTable: string;
  readonly sourceKey: string;
  readonly sequenceSlug: string;
  readonly sequenceName: string;
  readonly triggerKind?: SequenceTrigger;
  readonly channelKind: ChannelKind;
  readonly lineKey: string;
  readonly steps: readonly SequenceStepInput[];
  readonly contactId: string;
  readonly threadId?: string;
  readonly activityId?: string;
  readonly authorId?: string;
  readonly state?: EnrollmentState;
  readonly currentStep?: number;
  readonly nextDueAt?: string | null;
  readonly lastSentAt?: string | null;
  readonly uncertainStep?: number | null;
  readonly enrolledAt?: string;
}

export type ConversationSequenceImportReceipt =
  | {
      readonly outcome: "applied";
      readonly targetId: string;
      readonly sequenceId: string;
      readonly receiptId: string;
    }
  | { readonly outcome: "skipped"; readonly targetId: string; readonly receiptId: string }
  | { readonly outcome: "conflict" };

export async function importConversationSequence(
  pool: pg.Pool,
  company: string,
  person: PersonActor,
  session: ImportSessionCredentials,
  input: ConversationSequenceImport,
): Promise<ConversationSequenceImportReceipt> {
  const checked = validateSequenceInput({
    slug: input.sequenceSlug,
    name: input.sequenceName,
    ...(input.triggerKind ? { triggerKind: input.triggerKind } : {}),
    channelKind: input.channelKind,
    lineKey: input.lineKey,
    steps: input.steps,
  });
  const state = input.state ?? "paused";
  if (!isEnrollmentState(state)) {
    throw new ImportInputError("state", "unsupported enrollment state");
  }
  const currentStep = input.currentStep ?? 1;
  if (!Number.isSafeInteger(currentStep) || currentStep < 1 || currentStep > checked.steps.length) {
    throw new ImportInputError("currentStep", "currentStep out of range");
  }
  if (
    input.uncertainStep != null &&
    (!Number.isSafeInteger(input.uncertainStep) ||
      input.uncertainStep < 1 ||
      input.uncertainStep > checked.steps.length)
  ) {
    throw new ImportInputError("uncertainStep", "uncertainStep out of range");
  }
  if (input.nextDueAt != null && !Number.isFinite(Date.parse(input.nextDueAt))) {
    throw new ImportInputError("nextDueAt", "expected ISO timestamp");
  }
  if (input.lastSentAt != null && !Number.isFinite(Date.parse(input.lastSentAt))) {
    throw new ImportInputError("lastSentAt", "expected ISO timestamp");
  }
  if (input.enrolledAt != null && !Number.isFinite(Date.parse(input.enrolledAt))) {
    throw new ImportInputError("enrolledAt", "expected ISO timestamp");
  }
  const row = {
    sequenceSlug: checked.slug,
    sequenceName: checked.name,
    triggerKind: checked.triggerKind,
    channelKind: checked.channelKind,
    lineKey: checked.lineKey,
    steps: checked.steps,
    contactId: validateImportUuid(input.contactId, "contactId"),
    ...(input.activityId ? { activityId: validateImportUuid(input.activityId, "activityId") } : {}),
    ...(input.threadId ? { threadId: validateImportUuid(input.threadId, "threadId") } : {}),
    ...(input.authorId ? { authorId: validateImportUuid(input.authorId, "authorId") } : {}),
    state,
    currentStep,
    ...(input.nextDueAt ? { nextDueAt: input.nextDueAt } : {}),
    ...(input.lastSentAt ? { lastSentAt: input.lastSentAt } : {}),
    ...(input.uncertainStep != null ? { uncertainStep: input.uncertainStep } : {}),
    ...(input.enrolledAt ? { enrolledAt: input.enrolledAt } : {}),
  };

  return asViewer(pool, company, person, async (client) => {
    const result = await client.query<{ answer: ConversationSequenceImportReceipt }>(
      "select weft.import_conversation_sequence($1,$2,$3,$4,$5,$6) as answer",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(input.sourceTable),
        writtenSourceKey(input.sourceKey),
        JSON.stringify(row),
      ],
    );
    const answer = result.rows[0]?.answer;
    if (!answer) throw new Error("Missing conversation sequence import receipt");
    return answer;
  });
}
