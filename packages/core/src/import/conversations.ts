// SPDX-License-Identifier: AGPL-3.0-only
// Controlled S60 historical import adapter for Conversations (S83).
// Preserves original author, timestamp, channel line, delivery status, and
// local text-restriction rules while emitting zero alerts or outbound effects.
import {
  type ChannelKind,
  classifyMessageText,
  type DeliveryStatus,
  isChannelKind,
  normalizeLineKey,
  type ThreadState,
} from "@weft/plugin-conversations";
import type pg from "pg";
import type { PersonActor } from "../actions.ts";
import { asViewer } from "../contacts.ts";
import { validateSourceKey, validateSourceTable } from "./map.ts";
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
  if (typeof input.body !== "string" || input.body.length === 0 || input.body.length > 10_000) {
    throw new ImportInputError("body", "expected 1..10000 characters");
  }
  if (!Number.isFinite(Date.parse(input.sentAt))) {
    throw new ImportInputError("sentAt", "expected an ISO timestamp");
  }
  const classification = classifyMessageText({
    origin: input.origin ?? (input.channelKind === "email" ? "email" : "whatsapp"),
    label: input.label ?? "uncertain",
  });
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
    const result = await client.query<{ answer: ConversationImportReceipt }>(
      "select weft.import_conversation($1,$2,$3,$4,$5,$6) as answer",
      [
        validateImportUuid(session.sessionId, "sessionId"),
        hashImportToken(session.token),
        session.batchKey,
        validateSourceTable(input.sourceTable),
        validateSourceKey(input.sourceKey),
        JSON.stringify(row),
      ],
    );
    const answer = result.rows[0]?.answer;
    if (!answer) throw new Error("Missing conversation import receipt");
    return answer;
  });
}
