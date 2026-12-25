// SPDX-License-Identifier: AGPL-3.0-only
// Handing a contact to a colleague (migration 0144). The database says who can
// receive it and what stops, and moves everything in one transaction. A
// linked relative passes in the same transaction: all of them, or none.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError } from "./audit.ts";
import { contactRelationCursor } from "./contact-relations.ts";
import { asViewer, ContactInputError } from "./contacts.ts";
import { CONTACT_HANDED_OVER_REF, performAction } from "./core-actions.ts";

/** What a hand-over stops ("quotes" to "sequences") or leaves closed. */
export const HANDOVER_STOPS = Object.freeze([
  "quotes",
  "consents",
  "replies",
  "sequences",
  "chats",
  "mail",
] as const);
export type HandoverStop = (typeof HANDOVER_STOPS)[number];

/** Relatives that pass with a contact in one hand-over, at most. */
export const HANDOVER_FAMILY_LIMIT = 10;

export interface ContactHandover {
  /** The person in charge now: the hand-over is refused if it changes first. */
  readonly from: string;
  readonly people: readonly { readonly id: string; readonly name: string }[];
  readonly stops: readonly HandoverStop[];
  /** Restricted activities of the viewer that also concern another contact, and stay with them. */
  readonly stays: number;
  /** The same count when the relatives pass too. */
  readonly familyStays: number;
  /** All the relatives that pass with the contact, or null when one of them cannot. */
  readonly family:
    | readonly {
        readonly id: string;
        readonly name: string;
        readonly from: string;
        readonly stops: readonly HandoverStop[];
      }[]
    | null;
}

/** The people who can receive the contact and, for `to`, what stops. Null when the viewer cannot give it. */
export async function readContactHandover(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
  to: string | null = null,
): Promise<ContactHandover | null> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ view: ContactHandover | null }>(
      "select weft.contact_handover_for($1, $2) as view",
      [contactRelationCursor(contactId), contactRelationCursor(to)],
    );
    return result.rows[0]?.view ?? null;
  });
}

/** Who has the contact now, for a person who has just lost it. Null for anyone else. */
export async function readContactHolder(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: unknown,
): Promise<string | null> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ name: string | null }>(
      "select weft.contact_holder_for($1) as name",
      [contactRelationCursor(contactId)],
    );
    return result.rows[0]?.name ?? null;
  });
}

export interface HandoverInput {
  readonly from: string;
  readonly to: string;
  readonly reason: "given";
  /** Every relative the page showed, with who had it: the save finds them again. */
  readonly family?: readonly { readonly id: string; readonly from: string }[];
}

/**
 * Hands the contact, alone or with all its relatives, from the person in charge
 * to another. ContactInputError "passed" when it passed to someone else in the
 * meantime, "family" when its relatives are not those named, "stays" when open
 * work of it cannot pass to this person. Nothing changed then.
 */
export async function handOverContact(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  input: HandoverInput,
): Promise<void> {
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_HANDED_OVER_REF,
      target: { kind: "contact", id: contactId },
      input,
    });
  } catch (error) {
    // The refusal of a relative arrives inside the failure of the first contact.
    for (let cause = error; cause instanceof Error; cause = cause.cause) {
      if (cause instanceof ActionDeniedError) throw cause;
      const { code, constraint } = cause as { code?: unknown; constraint?: unknown };
      if (code === "55006")
        throw new ContactInputError(
          constraint === "family" || constraint === "stays" ? constraint : "passed",
        );
      if (code === "42501") throw new ActionDeniedError(CONTACT_HANDED_OVER_REF, "database");
    }
    throw error;
  }
}
