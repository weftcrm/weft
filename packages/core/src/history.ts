// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { type ContactDetailChange, contactDetailsRefusal } from "./contact-details.ts";
import { contactRelationCursor } from "./contact-relations.ts";
import { asViewer, normalizeContactPhone } from "./contacts.ts";
import {
  AUDIT_SEARCH_REF,
  CONTACT_PHONE_CHANGED_REF,
  CORE_ACTIONS,
  performAction,
} from "./core-actions.ts";
import { dealWritesOpen } from "./deals.ts";
import { FileInputError } from "./file-limits.ts";
import { QuoteSalesOffError, salesBarrierReady } from "./quote-gate.ts";

export type HistoryKind =
  | "contact"
  | "contact_status"
  | "record"
  | "record_type"
  | "company_theme"
  | "deal"
  | "deal_stage"
  | "quote";

interface HistoryFact {
  readonly id: string;
  readonly action: string;
  readonly version: number;
  readonly occurredAt: string;
  readonly outcome: "succeeded" | "failed";
}

/** Amounts are minor units. Only a document has a rounding and a total. */
interface DiscountValue {
  readonly bps: number;
  readonly minor: string | null;
  readonly rounding?: string | null;
  readonly total?: string;
}

export interface RecordHistory {
  readonly canEditPhone: boolean;
  readonly rows: readonly (HistoryFact & {
    readonly actorName: string | null;
    readonly service?: { id: string; version: number; by: string | null };
    readonly assistantLabel?: string;
    readonly assistantKind?: "key" | "access";
    readonly confirmedAt?: string;
    readonly imported?: boolean;
    readonly importSource?: string;
    readonly importConflict?: boolean;
    readonly originalAuthorName?: string | null;
    /** The import says that nobody recorded the author. */
    readonly originalAuthorNotRecorded?: boolean;
    readonly originalOccurredAt?: string | null;
    readonly canUndo: boolean;
    readonly custom?: { readonly label: string; readonly value: string | null };
    /** The corrected fields the viewer may read, old value and new one. */
    readonly details?: readonly ContactDetailChange[];
    /**
     * The price of a line that a person set, in minor units. `from` is null on a free line that was
     * added. A list price is null for who may not read the price list.
     */
    readonly price?: {
      readonly text: string;
      readonly currency: string;
      readonly from: string | null;
      readonly fromList: boolean;
      readonly to: string | null;
      readonly toList: boolean;
    };
    /** The discount that a person set, of a line or, without `text`, of the document. */
    readonly discount?: {
      readonly text: string | null;
      readonly currency: string;
      readonly from: DiscountValue;
      readonly to: DiscountValue;
    };
    /** Why a person cancelled an order. */
    readonly reason?: string;
    /** Who gave up the contact and who received it, as the viewer may name them. */
    readonly handover?: {
      readonly from: string | null;
      readonly to: string | null;
      /** Only who gave it up is in the way of the undo: they are not active any more. */
      readonly left: boolean;
    };
  })[];
  readonly next: string | null;
  readonly timeZone: string;
}

export interface ActorHistory {
  readonly rows: readonly (HistoryFact & {
    readonly kind: string;
    readonly target: string;
  })[];
  readonly next: string | null;
  readonly timeZone: string;
}

export const AUDIT_REASON_LIMIT = 300;
// biome-ignore lint/suspicious/noControlCharactersInRegex: remove controls before binding text.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

export class HistoryInputError extends Error {
  readonly field: "reason" | "phone" | "actor";

  constructor(field: HistoryInputError["field"]) {
    super(`invalid history input: ${field}`);
    this.name = "HistoryInputError";
    this.field = field;
  }
}

/** The contact cannot go back to a person who is not active any more. */
export class GiverLeftError extends ActionDeniedError {
  constructor() {
    super("undo", "database");
    this.name = "GiverLeftError";
  }
}

export function securityReason(value: unknown): string {
  const reason = typeof value === "string" ? value.replace(CONTROLS, "").trim() : "";
  if (reason.length === 0 || reason.length > AUDIT_REASON_LIMIT)
    throw new HistoryInputError("reason");
  return reason;
}

export function historyKind(value: unknown): HistoryKind | null {
  return value === "contact" ||
    value === "contact_status" ||
    value === "record" ||
    value === "record_type" ||
    value === "company_theme" ||
    value === "deal" ||
    value === "deal_stage" ||
    value === "quote"
    ? value
    : null;
}

function denied(action: string): never {
  throw new ActionDeniedError(action, "database");
}

function historyRefusal(action: string, error: unknown): never {
  const cause = error instanceof ActionFailedError ? error.cause : error;
  if (cause instanceof QuoteSalesOffError || error instanceof QuoteSalesOffError) {
    throw new QuoteSalesOffError();
  }
  if (cause instanceof FileInputError || error instanceof FileInputError) denied(action);
  const code = (cause as { code?: string } | null)?.code;
  if (typeof code === "string") denied(action);
  throw error;
}

export async function readRecordHistory(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  kind: HistoryKind,
  record: string,
  after?: string | null,
  dealWritableHint?: boolean,
): Promise<RecordHistory | null> {
  const id = contactRelationCursor(record);
  if (historyKind(kind) === null || id === null) return null;
  const view = await asViewer(pool, companyId, person, async (client) => {
    const result = await client.query<{ view: RecordHistory | null }>(
      "select weft.record_history_for($1, $2, $3) as view",
      [kind, id, contactRelationCursor(after)],
    );
    return result.rows[0]?.view ?? null;
  });
  // While Sales is off a quote's lines stay as they are, so no undo is offered.
  if (
    view !== null &&
    ((kind === "quote" && !(await salesBarrierReady())) ||
      ((kind === "deal" || kind === "deal_stage") &&
        !(dealWritableHint ?? (await dealWritesOpen(pool, companyId, person)))))
  ) {
    return { ...view, rows: view.rows.map((row) => ({ ...row, canUndo: false })) };
  }
  return view;
}

interface UndoTarget {
  readonly source: string;
  readonly action: string;
  readonly kind: HistoryKind;
  readonly id: string;
}

/** Passes the actual inverse through the action registry, including its audit fact. */
export async function undoHistory(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  kind: HistoryKind,
  record: string,
  fact: string,
): Promise<void> {
  const id = contactRelationCursor(record);
  const old = contactRelationCursor(fact);
  if (historyKind(kind) === null || id === null || old === null) denied("undo");
  // While Sales is off no quote change is undone, whatever the history allows.
  if (kind === "quote" && !(await salesBarrierReady())) throw new QuoteSalesOffError();
  try {
    const selected = await asViewer(pool, companyId, person, async (client) => {
      const row = await client.query<{ inverse: UndoTarget | { readonly left: true } | null }>(
        "select weft.history_undo_target($1, $2, $3) as inverse",
        [kind, id, old],
      );
      return row.rows[0]?.inverse ?? null;
    });
    if (selected === null) denied("undo");
    if ("left" in selected) throw new GiverLeftError();
    const declared = CORE_ACTIONS.find(({ ref }) => ref === selected.source)?.undo;
    if (declared?.kind !== "inverse" || declared.action !== selected.action) denied("undo");
    await performAction(pool, {
      companyId,
      actor: person,
      via: "web",
      action: selected.action,
      target: { kind: selected.kind, id: selected.id },
      undo: { kind, id, fact: old },
    });
  } catch (error) {
    throw contactDetailsRefusal(error) ?? historyRefusal("undo", error);
  }
}

export async function changeContactPhone(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  record: string,
  channel: string,
  value: unknown,
): Promise<void> {
  const id = contactRelationCursor(record);
  const channelId = contactRelationCursor(channel);
  if (id === null || channelId === null) denied(CONTACT_PHONE_CHANGED_REF);
  const phone = normalizeContactPhone(
    typeof value === "string" ? value.replace(CONTROLS, "") : value,
  );
  if (phone === null) throw new HistoryInputError("phone");
  try {
    await performAction(pool, {
      companyId,
      actor: person,
      via: "web",
      action: CONTACT_PHONE_CHANGED_REF,
      target: { kind: "contact", id },
      input: { channel: channelId, phone },
    });
  } catch (error) {
    historyRefusal(CONTACT_PHONE_CHANGED_REF, error);
  }
}

export async function maySearchAudit(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
): Promise<boolean> {
  return asViewer(pool, companyId, person, async (client) => {
    const result = await client.query<{ allowed: boolean }>(
      "select weft.audit_search_owner() as allowed",
    );
    return result.rows[0]?.allowed === true;
  });
}

export async function searchAuditActor(
  pool: pg.Pool,
  companyId: string,
  person: PersonActor,
  actor: string,
  reason: unknown,
  after?: string | null,
): Promise<ActorHistory> {
  try {
    if (!(await maySearchAudit(pool, companyId, person))) denied(AUDIT_SEARCH_REF);
    const id = contactRelationCursor(actor);
    if (id === null) throw new HistoryInputError("actor");
    return await performAction<ActorHistory>(pool, {
      companyId,
      actor: person,
      via: "web",
      action: AUDIT_SEARCH_REF,
      target: { kind: "audit_search", id: companyId },
      input: { actor: id, reason: securityReason(reason), after: contactRelationCursor(after) },
    });
  } catch (error) {
    return historyRefusal(AUDIT_SEARCH_REF, error);
  }
}
