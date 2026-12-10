// SPDX-License-Identifier: AGPL-3.0-only
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { asViewer, CONTACT_LIMITS, ContactInputError } from "./contacts.ts";
import { CONTACT_RELATION_CHANGED_REF, performAction } from "./core-actions.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TYPE = /^[a-z][a-z0-9_]{0,59}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the search strips controls.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

export interface ContactRelationChange {
  readonly relatedId: string;
  /** Null creates a relation only if the pair is unlinked. */
  readonly expectedType: string | null;
  /** Null removes the relation if its type matches expectedType. */
  readonly type: string | null;
}

interface RelationCandidate {
  readonly id: string;
  readonly name: string;
  readonly siteName: string | null;
  readonly types: readonly string[];
}

interface ContactRelation {
  readonly id: string;
  readonly name: string | null;
  readonly type: string;
  /** The allowed types, or empty when the viewer cannot edit the pair. */
  readonly types: readonly string[];
}

export interface ContactRelations {
  readonly relations: readonly ContactRelation[];
  readonly candidates: readonly RelationCandidate[];
  readonly canAdd: boolean;
  readonly moreCandidates: boolean;
}

function isType(value: unknown): value is string | null {
  return value === null || (typeof value === "string" && TYPE.test(value));
}

/** Validates the wire values. The database decides which pairs and types are allowed. */
export function contactRelationChange(
  contact: string,
  related: unknown,
  expectedType: unknown,
  type: unknown,
): ContactRelationChange {
  if (
    typeof contact !== "string" ||
    typeof related !== "string" ||
    !UUID.test(contact) ||
    !UUID.test(related) ||
    contact.toLowerCase() === related.toLowerCase() ||
    !isType(expectedType) ||
    !isType(type) ||
    expectedType === type
  ) {
    throw new ContactInputError("relation");
  }
  return { relatedId: related.toLowerCase(), expectedType, type };
}

export function contactRelationSearch(value: unknown): string {
  if (typeof value !== "string") return "";
  return Array.from(value.replace(CONTROLS, "").trim()).slice(0, CONTACT_LIMITS.search).join("");
}

/** Lists the relations the viewer may see and a page of eligible candidates. */
export async function readContactRelations(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
  search?: string,
): Promise<ContactRelations | null> {
  if (!UUID.test(contactId)) return null;
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ view: ContactRelations | null }>(
      "select weft.contact_relations_for($1, $2) as view",
      [contactId, contactRelationSearch(search)],
    );
    return result.rows[0]?.view ?? null;
  });
}

/** Changes the pair and records the parameters of its inverse in the same commit. */
export async function setContactRelation(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  change: ContactRelationChange,
): Promise<void> {
  const input = contactRelationChange(
    contactId,
    change.relatedId,
    change.expectedType,
    change.type,
  );
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_RELATION_CHANGED_REF,
      target: { kind: "contact", id: contactId.toLowerCase() },
      input,
    });
  } catch (error) {
    if (error instanceof ActionFailedError) {
      if (error.cause instanceof ActionDeniedError) throw error.cause;
      if ((error.cause as { code?: string } | null)?.code === "42501") {
        throw new ActionDeniedError(CONTACT_RELATION_CHANGED_REF, "database");
      }
    }
    throw error;
  }
}
