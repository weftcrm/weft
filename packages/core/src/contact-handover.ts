// SPDX-License-Identifier: AGPL-3.0-only
// Handing a contact to a colleague (migration 0144), or taking one over from a
// colleague of the same site (0146). The database says who can
// receive it and what stops, and moves everything in one transaction. A
// linked relative passes in the same transaction: all of them, or none. The
// contacts of a colleague who leaves pass one call each (0151).
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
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
  /** The group it belongs to, only for the person responsible: one notice for all of it. */
  readonly batch?: string;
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

/** Contacts of a colleague that one hand-over may name (weft.contact_group_for). */
export const HANDOVER_GROUP_LIMIT = 100;

/** A contact that stays: its name, when the viewer reads it, why, and who has it if it passed. */
interface StayingContact<Why> {
  readonly name: string | null;
  readonly why: Why;
  readonly holder?: string | null;
}

/** One contact of a group: it can pass, or `why` it stays. */
type GroupContact = { readonly id: string } & (
  | StayingContact<"passed" | "receiver">
  | {
      readonly name: string | null;
      readonly why?: undefined;
      readonly stops: readonly HandoverStop[];
      /** Its relatives, or null when there are none or one of them cannot pass. */
      readonly family: Relatives | null;
    }
);

export interface HandoverGroup {
  /** Who has the contacts, as the viewer may name them. */
  readonly person: string | null;
  /** The same for `to`. */
  readonly receiver: string | null;
  /** Who can receive them. Only without `to`. */
  readonly people: readonly { readonly id: string; readonly name: string }[];
  /** How each contact stands for `to`. Only those the viewer may give. */
  readonly contacts: readonly GroupContact[];
}

/** What the person responsible for the site may do with these contacts of `from`. */
export async function readHandoverGroup(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  { from, to, contacts }: { from: string; to: string | null; contacts: readonly string[] },
): Promise<HandoverGroup> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ view: HandoverGroup }>(
      "select weft.contact_group_for($1, $2, $3) as view",
      [from, to, contacts],
    );
    return (result.rows[0] as { view: HandoverGroup }).view;
  });
}

export interface GroupResult {
  readonly receiver: string | null;
  readonly passed: number;
  /** Those that stayed. "family" and "stays" as in ContactInputError. */
  readonly stayed: readonly StayingContact<
    "passed" | "receiver" | "family" | "stays" | "denied" | "failed"
  >[];
  /** Those the viewer may not give any more, without a name. */
  readonly gone: number;
}

/**
 * Hands the contacts of a colleague over, each in a call of its own: one that
 * cannot pass stays and the others pass. Relatives that are both in the group
 * pass together, so that what concerns both of them stays whole. `report`
 * gets each failure that is not a refusal.
 */
export async function handOverGroup(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  input: { readonly from: string; readonly to: string; readonly contacts: readonly string[] },
  report: (error: unknown) => void,
): Promise<GroupResult> {
  const { from, to } = input;
  const ids = [...new Set(input.contacts)];
  const read = () => readHandoverGroup(pool, companyId, actor, { from, to, contacts: ids });
  const { contacts, receiver } = await read();
  const batch = randomUUID();
  const passed = new Set<string>();
  const refused = new Map<string, GroupResult["stayed"][number]["why"]>();
  for (const contact of contacts) {
    if (contact.why || passed.has(contact.id)) continue;
    const left = (contact.family ?? []).filter((member) => !passed.has(member.id));
    const together = left.every(({ id, from: holder }) => holder === from && ids.includes(id));
    const family = together ? left : [];
    try {
      const call = { from, to, reason: "given", family, batch } as const;
      await handOverContact(pool, companyId, actor, contact.id, call);
      for (const id of [contact.id, ...family.map((member) => member.id)]) {
        passed.add(id);
        refused.delete(id);
      }
    } catch (error) {
      if (error instanceof ContactInputError) {
        refused.set(contact.id, error.problem as "passed" | "family" | "stays");
      } else if (error instanceof ActionDeniedError) refused.set(contact.id, "denied");
      else if (error instanceof ActionFailedError) {
        report(error);
        refused.set(contact.id, "failed");
      } else throw error;
    }
  }
  if (passed.size === ids.length) return { receiver, passed: passed.size, stayed: [], gone: 0 };
  // Asked again: a contact may have passed to someone else during the calls.
  // A session that ended meanwhile learns only how many passed.
  const last = await read().catch((error: unknown) => {
    if (refusalOf(error) === "denied") return { contacts: [] };
    throw error;
  });
  const now = last.contacts.filter(({ id }) => !passed.has(id));
  return {
    receiver,
    passed: passed.size,
    stayed: now.map((contact) =>
      contact.why ? contact : { name: contact.name, why: refused.get(contact.id) ?? "failed" },
    ),
    gone: ids.length - passed.size - now.length,
  };
}

export async function canTakeCard(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  id: string,
) {
  return asViewer(
    pool,
    companyId,
    viewer,
    async (client) =>
      (
        await client.query<{ allowed: boolean }>("select weft.contact_card_take($1) as allowed", [
          id,
        ])
      ).rows[0]?.allowed === true,
  );
}

/** No probe or relatives. The database checks card access again before moving the work. */
export async function takeCard(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  id: string,
  seen: string,
) {
  try {
    const from = await asViewer(
      pool,
      companyId,
      actor,
      async (client) =>
        (
          await client.query<{ assignee: string }>("select assignee from weft.contact_for($1)", [
            id,
          ])
        ).rows[0]?.assignee,
    );
    if (!from) return "denied" as const;
    if (takeMarks({ id, from, family: null }).contact !== seen) return "passed" as const;
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_TAKEN_REF,
      target: { kind: "contact", id },
      input: { from },
    });
  } catch (error) {
    if (error instanceof ActionDeniedError) throw error;
    const refused = refusalOf(error);
    if (!refused) throw error;
    return refused;
  }
}

/** Contacts a person takes over in 24 hours, at most (weft.contact_takes_spent). */
export const TAKE_LIMIT = 10;

type Relatives = readonly { readonly id: string; readonly from: string }[];

export interface TakeInput {
  readonly from: string;
  /** What the customer said. A relative has none: it follows the call `via`. A card uses neither. */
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
