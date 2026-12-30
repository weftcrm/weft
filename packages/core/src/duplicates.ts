// SPDX-License-Identifier: AGPL-3.0-only
// Company-wide duplicates (slice S16): telling a person that a contact they
// are about to add, or one they look at, may already exist in the company, also
// where they cannot see it; and merging two contacts into one, with a real
// undo.
//
// As for the contacts (contacts.ts), everything here runs on a pool of
// weft_business and reaches the data only through functions of the database
// that answer for the proven person (migration 0017):
// - two contacts are possible duplicates when they share one key, exactly: the
//   key of their name (duplicateNameKey()), of one email address (the address
//   as the channels keep it, normalizeContactEmail()) or of one phone number
//   (duplicatePhoneKey()). The database makes the same keys
//   (weft.duplicate_name_key() and weft.duplicate_phone_key()); a test
//   compares both. A key is never matched in part: no fragment and no
//   wildcard finds anything;
// - the check before adding a contact (checkContactDuplicates()) names the
//   contacts the person sees, with their id, and of a contact they do not see
//   only that one exists, the name of its site and the name of its assignee,
//   when a bundle of the resource "contact_duplicate" lets them learn that:
//   never its id, its name or any other field, and never more than one. It
//   costs one unit of a budget per person (DUPLICATE_CHECK_BUDGET), and it
//   never stops the creation: whether a contact is added is the admission's
//   alone, which says nothing of what the person cannot see;
// - on the page of a contact (readContactDuplicates()), the same answer about
//   the other contacts that share a key of the fields the person reads there.
//   A person may add a contact with values of their choice and open its page,
//   so the line about a contact they do not see spends the same budget, once
//   per contact and the very set of keys the page compares for that person;
//   past it the page reads without that line (limited);
// - a person merges one contact into another (core.contact.merged@1) when
//   they read every field of both and one single bundle of theirs updates
//   every field of both. The shares of the absorbed contact stay with it, so a
//   merge never lets anyone read more than before. The inverse
//   (core.contact.unmerged@1) gives back exactly what the merge moved, for the
//   latest merge into a contact first, and only while every moved row is
//   still as the merge left it, every column of it.
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError } from "./audit.ts";
import {
  asViewer,
  ContactInputError,
  normalizeContactEmail,
  normalizeContactName,
  normalizeContactPhone,
} from "./contacts.ts";
import { CONTACT_MERGED_REF, CONTACT_UNMERGED_REF, performAction } from "./core-actions.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The combining accents a name key drops once decomposed (NFKD).
const ACCENTS = /[\u0300-\u036f]/g;
// The characters that separate the words of a name key: the ASCII characters
// that are not letters or digits, the Latin-1 signs, the multiplication and
// division signs, the Ogham space mark U+1680, the general punctuation and
// spaces of U+2000 to U+206F, the ideographic space and punctuation of U+3000
// to U+3003, and U+FEFF: every space that \s matches. The same class as
// weft.duplicate_name_key() (migration 0017).
const SEPARATORS =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters separate words too.
  /[\u0001-\u002f\u003a-\u0040\u005b-\u0060\u007b-\u00bf\u00d7\u00f7\u1680\u2000-\u206f\u3000-\u3003\ufeff]+/;
const NOT_DIGITS = /[^0-9]/g;

/**
 * How many duplicate checks a person makes in a window before the next one is
 * refused until the oldest leaves it (migration 0017). [proposal]
 */
export const DUPLICATE_CHECK_BUDGET = Object.freeze({ checks: 30, minutes: 10 });

/** The fewest digits a phone number has to be compared at all. */
export const DUPLICATE_PHONE_DIGITS = 6;

/**
 * The key of a name: its compatibility decomposition (NFKD) without the
 * combining accents of U+0300 to U+036F, each character in lowercase by the
 * simple mapping of Unicode, cut into words at every separator (SEPARATORS),
 * and its words sorted by their UTF-8 bytes and joined with one space. Null
 * when no word is left. "Bianchi, Anna" and "anna  BIANCHI" give "anna
 * bianchi". weft.duplicate_name_key() makes the same in the database.
 */
export function duplicateNameKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const bare = value.normalize("NFKD").replace(ACCENTS, "");
  // One code point at a time, so no rule of context (a final sigma) applies:
  // the simple mapping, as the collation pg_c_utf8 lowercases.
  let lower = "";
  for (const character of bare) lower += character.toLowerCase();
  const words = lower.split(SEPARATORS).filter((word) => word !== "");
  if (words.length === 0) return null;
  words.sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
  return words.join(" ");
}

/**
 * The key of a phone number: its ASCII digits without a leading 00 (the
 * international prefix written with zeros, so 0039 and +39 give the same
 * key), or null with fewer than DUPLICATE_PHONE_DIGITS digits left.
 * weft.duplicate_phone_key() makes the same in the database.
 */
export function duplicatePhoneKey(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const digits = value.replace(NOT_DIGITS, "");
  const key = digits.startsWith("00") ? digits.slice(2) : digits;
  return key.length >= DUPLICATE_PHONE_DIGITS ? key : null;
}

/** What a person is about to add: the values of the form, as written. */
export interface DuplicateProbe {
  readonly name?: string;
  readonly email?: string;
  readonly phone?: string;
}

/** A possible duplicate the person sees: its id, and what they read of it. */
export interface SeenDuplicate {
  readonly id: string;
  readonly name: string | null;
  readonly siteName: string | null;
  readonly assigneeName: string | null;
}

/** A possible duplicate the person may merge, on the page of a contact. */
export interface SeenContactDuplicate extends SeenDuplicate {
  readonly canMerge: boolean;
  readonly mergeProblem?: "merge_accepted";
}

/**
 * A possible duplicate the person does not see: only the name of its site and
 * the name of its assignee, each null when no bundle of theirs names it.
 */
export interface HiddenDuplicate {
  readonly siteName: string | null;
  readonly assigneeName: string | null;
}

/**
 * The answer of a duplicate check: the contacts the person sees (at most five)
 * and the one they do not see, or null; "limited" when the budget of checks is
 * spent; "denied" when the session is no longer a full one of the person.
 */
export type DuplicateCheck =
  | {
      readonly state: "checked";
      readonly seen: readonly SeenDuplicate[];
      readonly elsewhere: HiddenDuplicate | null;
      /** One of them is of a colleague and the viewer may take it over: only when asked. */
      readonly take?: boolean;
    }
  | { readonly state: "limited" }
  | { readonly state: "denied" };

/**
 * The possible duplicates of a contact, as its page shows them. `limited` when
 * the line about a contact the viewer does not see waits for their budget of
 * checks: `elsewhere` is null then, whatever the company holds.
 */
export interface ContactDuplicates {
  readonly seen: readonly SeenContactDuplicate[];
  readonly elsewhere: HiddenDuplicate | null;
  readonly limited: boolean;
}

/**
 * A merge into a contact that is not undone, as its page shows it. The id and
 * the name of the absorbed contact come only with a merge the viewer may undo
 * (canUndo); for any other they are null.
 */
export interface ContactMerge {
  readonly absorbedId: string | null;
  readonly absorbedName: string | null;
  readonly mergedByName: string | null;
  readonly mergedAt: Date;
  readonly canUndo: boolean;
}

/** The input of core.contact.merged@1 and core.contact.unmerged@1. */
export interface MergeInput {
  readonly absorbedId: string;
}

/** What the fact of a merge, or of its inverse, keeps: the absorbed contact. */
export interface MergedContact {
  readonly previous: readonly string[];
}

/** The values of a probe the database compares, or null for one it does not. */
export interface DuplicateProbeValues {
  readonly name: string | null;
  readonly email: string | null;
  readonly phone: string | null;
}

/**
 * The values of `probe` the database compares, each written by the very rule
 * that writes it when the contact is added (contactInput()): the name as
 * normalizeContactName() keeps it, when it has a key; the email address as
 * normalizeContactEmail() writes it; the phone number as
 * normalizeContactPhone() writes it. So a value typed with a tab or another
 * space between its words finds the contact added with that same value. A
 * value the form would refuse is not compared.
 */
export function duplicateProbeValues(probe: DuplicateProbe): DuplicateProbeValues {
  const name = normalizeContactName(probe.name);
  const present = (value: unknown) => typeof value === "string" && value.trim() !== "";
  return {
    name: name !== null && duplicateNameKey(name) !== null ? name : null,
    email: present(probe.email) ? normalizeContactEmail(probe.email) : null,
    phone: present(probe.phone) ? normalizeContactPhone(probe.phone) : null,
  };
}

function errorCode(error: unknown): unknown {
  return (error as { code?: unknown } | null)?.code;
}

/**
 * What `viewer` learns of the contacts that hold a key of `probe`, which they
 * are about to add. A probe with no value to compare asks nothing of the
 * database, and costs nothing; every other one costs a unit of the viewer's
 * budget (DUPLICATE_CHECK_BUDGET). The answer never stops the creation.
 */
export async function checkContactDuplicates(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  probe: DuplicateProbe,
  { take = false }: { readonly take?: boolean } = {},
): Promise<DuplicateCheck> {
  const values = duplicateProbeValues(probe);
  if (
    values.name === null &&
    values.email === null &&
    (values.phone === null || duplicatePhoneKey(values.phone) === null)
  ) {
    return { state: "checked", seen: [], elsewhere: null };
  }
  try {
    const { rows, offered } = await asViewer(pool, companyId, viewer, async (client) => {
      const found = await client.query<{
        seen: boolean;
        contact_id: string | null;
        name: string | null;
        site_label: string | null;
        assignee_display_name: string | null;
        limited: boolean;
      }>(
        `select seen, contact_id, name, site_label, assignee_display_name, limited
           from weft.contact_duplicate_check($1, $2, $3)`,
        [values.name, values.email, values.phone],
      );
      const asks = take && found.rows.length > 0 && !found.rows.some((row) => row.limited);
      // The same transaction, so the check that was just paid for answers this too.
      const offer = asks
        ? await client.query<{ offered: boolean }>(
            "select weft.contact_take_for($1, $2, $3) is not null as offered",
            [values.name, values.email, values.phone],
          )
        : undefined;
      return { rows: found.rows, offered: offer?.rows[0]?.offered === true };
    });
    // Past the budget the database answers one row that says so, and commits.
    if (rows.some((row) => row.limited)) return { state: "limited" };
    const seen: SeenDuplicate[] = [];
    let elsewhere: HiddenDuplicate | null = null;
    for (const row of rows) {
      if (row.seen && row.contact_id !== null) {
        seen.push({
          id: row.contact_id,
          name: row.name,
          siteName: row.site_label,
          assigneeName: row.assignee_display_name,
        });
      } else if (!row.seen) {
        elsewhere = { siteName: row.site_label, assigneeName: row.assignee_display_name };
      }
    }
    return { state: "checked", seen, elsewhere, ...(offered && { take: true }) };
  } catch (error) {
    // A session that stopped being a full one of the viewer since the caller
    // checked it: a denial, not a failure.
    if (errorCode(error) === "42501") return { state: "denied" };
    throw error;
  }
}

/**
 * The possible duplicates of contact `contactId` as `viewer` may see them: the
 * ones they see, with whether they may merge each into it, and the one they do
 * not see, or null. Empty for a contact they do not see, or that does not
 * exist.
 */
export async function readContactDuplicates(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
): Promise<ContactDuplicates> {
  if (typeof contactId !== "string" || !UUID.test(contactId)) {
    return { seen: [], elsewhere: null, limited: false };
  }
  const rows = await asViewer(pool, companyId, viewer, async (client) => {
    const found = await client.query<{
      seen: boolean;
      contact_id: string | null;
      name: string | null;
      site_label: string | null;
      assignee_display_name: string | null;
      can_merge: boolean;
      problem: string | null;
      limited: boolean;
    }>(
      `select seen, contact_id, name, site_label, assignee_display_name, can_merge, limited,
              case when seen and not can_merge then weft.contact_merge_problem($1, contact_id, false) end as problem
         from weft.contact_duplicates_for($1)`,
      [contactId.toLowerCase()],
    );
    return found.rows;
  });
  const seen: SeenContactDuplicate[] = [];
  let elsewhere: HiddenDuplicate | null = null;
  let limited = false;
  for (const row of rows) {
    if (row.limited) {
      limited = true;
    } else if (row.seen && row.contact_id !== null) {
      seen.push({
        id: row.contact_id,
        name: row.name,
        siteName: row.site_label,
        assigneeName: row.assignee_display_name,
        canMerge: row.can_merge,
        ...(row.problem === "merge_accepted" ? { mergeProblem: row.problem } : {}),
      });
    } else if (!row.seen) {
      elsewhere = { siteName: row.site_label, assigneeName: row.assignee_display_name };
    }
  }
  return { seen, elsewhere: limited ? null : elsewhere, limited };
}

/**
 * The merges into contact `contactId` that are not undone, latest first, as
 * `viewer` may see them: only those of a contact they see, and with its id and
 * name only when they may undo that merge. Empty for a contact they do not
 * see.
 */
export async function readContactMerges(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
): Promise<ContactMerge[]> {
  if (typeof contactId !== "string" || !UUID.test(contactId)) return [];
  return asViewer(pool, companyId, viewer, async (client) => {
    const found = await client.query<{
      absorbed_id: string | null;
      absorbed_name: string | null;
      merged_by_name: string | null;
      merged_at: Date;
      can_undo: boolean;
    }>(
      `select absorbed_id, absorbed_name, merged_by_name, merged_at, can_undo
         from weft.contact_merges_for($1)`,
      [contactId.toLowerCase()],
    );
    return found.rows.map((row) => ({
      absorbedId: row.absorbed_id,
      absorbedName: row.absorbed_name,
      mergedByName: row.merged_by_name,
      mergedAt: row.merged_at,
      canUndo: row.can_undo,
    }));
  });
}

/**
 * The contact that contact `contactId` was merged into, through every later merge, for a page where
 * `viewer` was filling in a field. Null when it was not merged, when they could not read it, and
 * when they cannot fill in a field of the one that is left.
 */
export async function readContactSurvivor(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
): Promise<string | null> {
  if (typeof contactId !== "string" || !UUID.test(contactId)) return null;
  return asViewer(pool, companyId, viewer, async (client) => {
    const found = await client.query<{ survivor: string | null }>(
      "select weft.contact_survivor_for($1) as survivor",
      [contactId.toLowerCase()],
    );
    return found.rows[0]?.survivor ?? null;
  });
}

function requireContact(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new ContactInputError("contact");
  return value.toLowerCase();
}

/**
 * Asks the database what would stop `actor` from merging, or unmerging (when
 * `undo`), before the call: any reason reads as ContactInputError "merge", the
 * same for a contact out of their reach and one that does not exist. Nothing
 * is recorded for it. A session no longer a full one of the actor is an
 * ActionDeniedError ("database"), as for any call.
 */
async function mergeProblem(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  action: string,
  survivorId: string,
  absorbedId: string,
  undo: boolean,
): Promise<void> {
  let problem: string | null;
  try {
    problem = await asViewer(pool, companyId, actor, async (client) => {
      const found = await client.query<{ problem: string | null }>(
        "select weft.contact_merge_problem($1, $2, $3) as problem",
        [survivorId, absorbedId, undo],
      );
      return found.rows[0]?.problem ?? null;
    });
  } catch (error) {
    if (errorCode(error) === "42501") throw new ActionDeniedError(action, "database");
    throw error;
  }
  if (problem === "merge_accepted") throw new ContactInputError("merge_accepted");
  if (problem === "merge_quote_email") throw new ContactInputError("merge_quote_email");
  if (problem === "merge_quote") throw new ContactInputError("merge_quote");
  if (problem !== null) throw new ContactInputError("merge");
}

/**
 * `actor` merges contact `absorbedId` into contact `survivorId`: what the
 * survivor lacks of the absorbed contact (email addresses and phone numbers),
 * its notes and the history of its status move to the survivor (each change
 * of status marked as merged), its shares stay with it, and the absorbed
 * contact reads as missing from then on. Refused before the
 * call (ContactInputError "merge") unless the actor reads every field of both
 * and one single bundle of theirs updates every field of both, and one bundle
 * updates deals of both; the database checks it again inside the call.
 */
export async function mergeContacts(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  survivorId: string,
  absorbedId: string,
): Promise<void> {
  const survivor = requireContact(survivorId);
  const absorbed = requireContact(absorbedId);
  if (survivor === absorbed) throw new ContactInputError("merge");
  await mergeProblem(pool, companyId, actor, CONTACT_MERGED_REF, survivor, absorbed, false);
  const input: MergeInput = { absorbedId: absorbed };
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_MERGED_REF,
      target: { kind: "contact", id: survivor },
      input,
    });
  } catch (error) {
    if (errorCode(error instanceof Error ? error.cause : error) === "55000")
      throw new ContactInputError("merge_sales_off");
    // Acceptance may have committed between the pre-check and the team lock.
    await mergeProblem(pool, companyId, actor, CONTACT_MERGED_REF, survivor, absorbed, false).catch(
      (reason) => {
        if (reason instanceof ContactInputError && reason.problem === "merge_accepted")
          throw reason;
      },
    );
    throw error;
  }
}

/**
 * `actor` undoes the merge of contact `absorbedId` into contact `survivorId`:
 * what that merge moved goes back, and the absorbed contact is one of its own
 * again. Only the latest merge into the survivor that is not undone, while
 * every row it moved is still as the merge left it, under the same rules as
 * the merge (ContactInputError "merge" before the call). A later quote that
 * links a deal the merge moved keeps the merge: ContactInputError
 * "merge_quote" for a person who may read that quote and its deal, "merge"
 * for anyone else.
 */
export async function unmergeContacts(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  survivorId: string,
  absorbedId: string,
): Promise<void> {
  const survivor = requireContact(survivorId);
  const absorbed = requireContact(absorbedId);
  await mergeProblem(pool, companyId, actor, CONTACT_UNMERGED_REF, survivor, absorbed, true);
  const input: MergeInput = { absorbedId: absorbed };
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: CONTACT_UNMERGED_REF,
      target: { kind: "contact", id: survivor },
      input,
    });
  } catch (error) {
    if (errorCode(error instanceof Error ? error.cause : error) === "55000")
      throw new ContactInputError("merge_sales_off");
    // A quote that links a moved deal may arrive between the check and the
    // call. Ask again, so that refusal reads as the same "merge_quote". Any
    // other refusal stays as the call gave it.
    const problem = await asViewer(pool, companyId, actor, async (client) => {
      const found = await client.query<{ problem: string | null }>(
        "select weft.contact_merge_problem($1, $2, true) as problem",
        [survivor, absorbed],
      );
      return found.rows[0]?.problem ?? null;
    }).catch(() => null);
    if (problem === "merge_quote_email") throw new ContactInputError("merge_quote_email");
    if (problem === "merge_quote") throw new ContactInputError("merge_quote");
    throw error;
  }
}

/** Automatic intake uses the operator's ordinary budget and field grants.
 * Hand only the minimal warning to the internal review queue. Never return
 * the existence of a match, a contact id or a name to the submitting visitor.
 */
export async function checkIncomingDuplicates(
  pool: pg.Pool,
  companyId: string,
  operator: PersonActor,
  probe: DuplicateProbe,
  warn: (warning: { elsewhere: HiddenDuplicate | null }) => Promise<void>,
): Promise<void> {
  const result = await checkContactDuplicates(pool, companyId, operator, probe);
  if (result.state === "checked" && (result.elsewhere || result.seen.length > 0)) {
    await warn({ elsewhere: result.elsewhere });
  }
}
