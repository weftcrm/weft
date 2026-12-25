// SPDX-License-Identifier: AGPL-3.0-only
// Correcting the data of a contact (migration 0159): name, person or company, source, address,
// email addresses and phone numbers in one save. The database decides which fields a person may
// change, and writes nothing when one of them no longer has the value the person read.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError } from "./audit.ts";
import { contactRelationCursor } from "./contact-relations.ts";
import {
  asViewer,
  ContactInputError,
  contactAddress,
  isContactKind,
  isContactSource,
  normalizeContactEmail,
  normalizeContactName,
  normalizeContactPhone,
} from "./contacts.ts";
import { CONTACT_DETAILS_CHANGED_REF, performAction } from "./core-actions.ts";

export type ContactDetailField = "name" | "kind" | "source" | "address" | "email" | "phone";

/** One field as the person read it (`from`) and wants it (`to`). Null is an empty one. */
export interface ContactDetailChange {
  readonly field: ContactDetailField;
  /** The email address or phone number; without it, a new one. */
  readonly id?: string;
  readonly from: string | null;
  readonly to: string | null;
}

export interface ContactDetailsOpen {
  /** The fields this person changes; person or company goes with "name". */
  readonly fields: readonly Exclude<ContactDetailField, "kind">[];
  /** False while something of the contact needs a person. */
  readonly kind: boolean;
}

/** What this person may correct, or null when nothing. */
export async function readContactDetailsOpen(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
): Promise<ContactDetailsOpen | null> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ view: ContactDetailsOpen | null }>(
      "select weft.contact_details_for($1) as view",
      [contactRelationCursor(contactId)],
    );
    return result.rows[0]?.view ?? null;
  });
}

/** A value by the rules of a new contact, or a ContactInputError. */
function detail(field: ContactDetailField, written: string): string | null {
  if (field === "address") return contactAddress(written);
  if (written.trim() === "" && field !== "name" && field !== "kind") return null;
  const value =
    field === "name"
      ? normalizeContactName(written)
      : field === "email"
        ? normalizeContactEmail(written)
        : field === "phone"
          ? normalizeContactPhone(written)
          : (field === "kind" ? isContactKind(written) : isContactSource(written))
            ? written
            : null;
  if (value === null) throw new ContactInputError(field);
  return value;
}

/**
 * The changes to write, from every field the person had in front of them. A value left as it was
 * is not checked again: an older one stays. A second equal address or number is not kept.
 */
export function contactDetailChanges(
  fields: readonly ContactDetailChange[],
): readonly ContactDetailChange[] {
  const next = fields.map((item) => {
    const to = item.to ?? "";
    return { ...item, to: to === (item.from ?? "") ? item.from : detail(item.field, to) };
  });
  const kept = next.filter((item) => item.to === item.from).map(({ field, to }) => field + to);
  const changes: ContactDetailChange[] = [];
  for (const item of next) {
    if (item.to === item.from) continue;
    const twice = kept.includes(item.field + item.to);
    if (!twice) kept.push(item.field + item.to);
    if (!twice || item.from !== null) changes.push(twice ? { ...item, to: null } : item);
  }
  return changes;
}

/** Why the database refused a correction, or its undo, when a person can do something about it. */
export function contactDetailsRefusal(error: unknown): ContactInputError | null {
  const { code, constraint } = ((error as Error).cause ?? error) as Record<string, unknown>;
  if (constraint === "held") return new ContactInputError("held");
  if (constraint === "kind") return new ContactInputError("kind_closed");
  return code === "23505" || constraint === "changed" ? new ContactInputError("changed") : null;
}

/**
 * Corrects the contact, or changes nothing. ContactInputError "changed" when a field changed
 * meanwhile, "held" while an erasure waits, "kind_closed" when it must stay a person.
 */
export async function changeContactDetails(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  fields: readonly ContactDetailChange[],
): Promise<void> {
  const changes = contactDetailChanges(fields);
  if (changes.length === 0) return;
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_DETAILS_CHANGED_REF,
      target: { kind: "contact", id: contactId },
      input: { changes },
    });
  } catch (error) {
    if (((error as Error).cause as { code?: unknown } | undefined)?.code === "42501")
      throw new ActionDeniedError(CONTACT_DETAILS_CHANGED_REF, "database");
    throw contactDetailsRefusal(error) ?? error;
  }
}
