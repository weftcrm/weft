// SPDX-License-Identifier: AGPL-3.0-only
// Handing a contact to a colleague (migration 0144), or taking one over from a
// colleague of the same site (0146). The database says who can
// receive it and what stops, and moves everything in one transaction. A
// linked relative passes in the same transaction: all of them, or none.
import { createHash } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError } from "./audit.ts";
import { contactRelationCursor } from "./contact-relations.ts";
import { asViewer, ContactInputError } from "./contacts.ts";
import { CONTACT_HANDED_OVER_REF, CONTACT_TAKEN_REF, performAction } from "./core-actions.ts";
import {
  type DuplicateProbe,
  type DuplicateProbeValues,
  duplicateProbeValues,
} from "./duplicates.ts";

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
    const refused = refusalOf(error);
    if (refused === "denied") throw new ActionDeniedError(CONTACT_HANDED_OVER_REF, "database");
    if (refused !== undefined && refused !== "spent") throw new ContactInputError(refused);
    throw error;
  }
}

/** Why the database refused. That of a relative arrives inside the failure of the first contact. */
function refusalOf(error: unknown): "passed" | "family" | "stays" | "spent" | "denied" | undefined {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    const { code, constraint } = cause as { code?: unknown; constraint?: unknown };
    if (code === "55006")
      return constraint === "family" || constraint === "stays" ? constraint : "passed";
    if (code === "54000") return "spent";
    if (code === "42501" || cause instanceof ActionDeniedError) return "denied";
  }
  return undefined;
}

/** Contacts a person takes over in 24 hours, at most (weft.contact_takes_spent). */
export const TAKE_LIMIT = 10;

type Relatives = readonly { readonly id: string; readonly from: string }[];

export interface TakeInput {
  readonly from: string;
  /** What the customer said. A relative has none: it follows the call `via`. */
  readonly probe?: DuplicateProbeValues;
  readonly via?: string;
  readonly family?: Relatives;
}

/**
 * What a colleague may take with the values they typed. "spent": the limit of
 * the day. The ids are for the server: no page shows those of a contact.
 */
export type TakeOffer =
  | { readonly state: "limited" | "spent" }
  | {
      readonly state: "ready";
      readonly id: string;
      readonly from: string;
      readonly person: string;
      /** The relatives that follow, or null when one of them cannot. */
      readonly family: Relatives | null;
    };

/** What a page keeps of an offer, to tell a later change without any id. */
export interface TakeMarks {
  readonly contact: string;
  readonly family: string;
}

export function takeMarks({
  id,
  from,
  family,
}: Pick<Extract<TakeOffer, { state: "ready" }>, "id" | "from" | "family">): TakeMarks {
  const mark = (value: unknown) =>
    createHash("sha256").update(JSON.stringify(value)).digest("base64url");
  return {
    contact: mark([id, from]),
    family: mark(family?.map((member) => `${member.id}:${member.from}`).sort() ?? null),
  };
}

/** The contact with these values that the viewer may take over. Null when there is none. */
export async function readContactTake(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  probe: DuplicateProbe,
): Promise<TakeOffer | null> {
  const { name, email, phone } = duplicateProbeValues(probe);
  if (email === null && phone === null) return null;
  try {
    return await asViewer(pool, companyId, viewer, async (client) => {
      const result = await client.query<{ offer: TakeOffer | null }>(
        "select weft.contact_take_for($1, $2, $3) as offer",
        [name, email, phone],
      );
      return result.rows[0]?.offer ?? null;
    });
  } catch (error) {
    // A session that ended meanwhile takes nothing.
    if (refusalOf(error) === "denied") return null;
    throw error;
  }
}

export type TakeResult =
  | { readonly state: "taken"; readonly id: string }
  /** Someone else has it now. Nothing changed. */
  | { readonly state: "passed"; readonly person: string }
  | { readonly state: "limited" | "spent" | "family" | "stays" | "denied" };

/**
 * Takes over the contact with these values, from the person whom the viewer was
 * shown (`seen`), alone or with all the relatives counted there. Any change
 * since then refuses everything.
 */
export async function takeContact(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  probe: DuplicateProbe,
  { seen, family }: { readonly seen: TakeMarks; readonly family: boolean },
): Promise<TakeResult> {
  const offer = await readContactTake(pool, companyId, actor, probe);
  if (offer === null) return { state: "denied" };
  if (offer.state !== "ready") return { state: offer.state };
  const { id, from, person } = offer;
  const now = takeMarks(offer);
  if (now.contact !== seen.contact) return { state: "passed", person };
  if (family && (offer.family === null || now.family !== seen.family)) return { state: "family" };
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_TAKEN_REF,
      target: { kind: "contact", id },
      input: {
        from,
        probe: duplicateProbeValues(probe),
        family: family ? (offer.family ?? []) : [],
      },
    });
    return { state: "taken", id };
  } catch (error) {
    const refused = refusalOf(error);
    if (refused === undefined) throw error;
    if (refused !== "passed") return { state: refused };
    // It passed between the question and the call: ask who has it now.
    const next = await readContactTake(pool, companyId, actor, probe);
    return next?.state === "ready" && next.from !== from
      ? { state: "passed", person: next.person }
      : { state: "denied" };
  }
}
