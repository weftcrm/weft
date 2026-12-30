// SPDX-License-Identifier: AGPL-3.0-only
// What the pages of the contacts read (slices S14 to S16), for the person of a full
// session and as that person may see it: the database answers each read with
// what the person's bundles cover and nothing else (@weft/core contacts.ts).
//
// A read the database refuses to the session (42501: the session stopped
// being a full one while the page renders, a role that starts to require
// two-step sign-in, a deactivation) reads as nothing to show, like a database
// that is not configured; any other failure is an error of the page.
import {
  type Bundle,
  bundlesOffer,
  type ContactDetail,
  type ContactDetailsOpen,
  type ContactDirectory,
  type ContactDuplicates,
  type ContactField,
  type ContactFileCapabilityRow,
  type ContactFileRow,
  type ContactFilters,
  type ContactHandover,
  type ContactMerge,
  type ContactRelations,
  type ContactRow,
  type ContactStatus,
  type ContactStatusView,
  canReadContact,
  canTakeCard,
  contactFilesAvailable,
  HANDOVER_GROUP_LIMIT,
  type HandoverGroup,
  mayOpenWhatsapp,
  type PersonActor,
  readAddressView,
  readAgenda,
  readBundles,
  readContact,
  readContactActivities,
  readContactDetailsOpen,
  readContactDirectory,
  readContactDuplicates,
  readContactFileCapabilities,
  readContactFiles,
  readContactHandover,
  readContactHolder,
  readContactMerges,
  readContactPage,
  readContactRelations,
  readContactSites,
  readContactStatus,
  readContactStatuses,
  readContactSurvivor,
  readConversationStart,
  readHandoverGroup,
  readRecentContacts,
  readSites,
  type Site,
} from "@weft/core";
import { headers } from "next/headers";
import { instanceCompanyId } from "../../lib/company";
import {
  applySavedView,
  contactFiltersFrom,
  contactListReturn,
  creatableFields,
  type FilterValues,
  givesContacts,
  readContactFilters,
  savedViewStatus,
  whatsappHref,
} from "../../lib/contacts";
import { whatsappInbox } from "../../lib/conversations";
import { businessPool } from "../../lib/database";
import { logEvent } from "../../lib/log";
import { personOf, readSession } from "../../lib/visitor";

/** The person of the request's full session, or undefined. */
export async function viewer(): Promise<PersonActor | undefined> {
  try {
    return personOf(await readSession(await headers()));
  } catch (error) {
    logEvent("contacts.session-unavailable", error);
    return undefined;
  }
}

const refused = (error: unknown) => (error as { code?: unknown } | null)?.code === "42501";

/** Runs `read` on the business pool, or answers undefined (no database, or a refused session). */
export async function asPerson<T>(
  read: (pool: NonNullable<ReturnType<typeof businessPool>>, companyId: string) => Promise<T>,
): Promise<T | undefined> {
  const pool = businessPool();
  const companyId = instanceCompanyId();
  if (pool === undefined || companyId === undefined) return undefined;
  try {
    return await read(pool, companyId);
  } catch (error) {
    if (refused(error)) return undefined;
    throw error;
  }
}

// During an in-place upgrade this web process can serve the previous schema.
// Fall back only when this specific new function is absent. Permission failures
// and errors inside the function still follow the normal read handling.
const absent = (error: unknown, name: string) =>
  error instanceof Error &&
  "code" in error &&
  error.code === "42883" &&
  error.message.includes(`weft.${name}(`);

export async function whenAvailable<T>(
  name: string,
  read: () => Promise<T>,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (absent(error, name)) return undefined;
    throw error;
  }
}

/** The list of the contacts page. */
export interface ContactList {
  readonly rows: readonly ContactRow[];
  /** The contact the next page goes on after; null when this page is the last. */
  readonly next: string | null;
  /** The sites the person may read the name of, to filter by. */
  readonly sites: readonly Site[];
  /** Whether the person may add a contact at some site. */
  readonly canAdd: boolean;
  /** The statuses of the company, in their order, to name and filter by. */
  readonly statuses: readonly ContactStatus[];
  /**
   * Hints for the list only. Home does not ask, and reads as allowed to see
   * whatever the database returned. The database decides every action again.
   */
  readonly canRead: boolean;
  readonly canUpdateStatus: boolean;
  /** The saved view, with its ready status filled in when the company has one. */
  readonly values?: FilterValues;
  readonly directory?: ContactDirectory;
  /** Who can receive the contacts of the colleague of the filter, for the person responsible. */
  readonly group?: HandoverGroup;
}

/** The contacts of one colleague stand on one page, in every view, so that they can pass together. */
const directoryLimit = (values: FilterValues) => (values.person ? HANDOVER_GROUP_LIMIT : 15);

/** Resolve the same status, cursor and page size for the list and its record links. */
function directoryQuery(
  person: PersonActor,
  filters: ContactFilters,
  values: FilterValues,
  statuses: readonly ContactStatus[],
) {
  const applied = applySavedView(values, statuses);
  const query = {
    ...contactFiltersFrom(applied, person.id, filters.after),
    limit: directoryLimit(applied),
  };
  return { applied, query };
}

/** The directory of a saved view. "To call back" looks at the open work, not at a status. */
async function directoryFor(
  pool: Parameters<typeof readContactDirectory>[0],
  companyId: string,
  person: PersonActor,
  filters: ContactFilters,
  values: FilterValues,
  statuses: readonly ContactStatus[],
  contact?: string,
) {
  const read = (query: ContactFilters, due?: boolean) =>
    readContactDirectory(pool, companyId, person, query, !!values.descending, contact, due);
  const withDue = (query: ContactFilters, due: boolean) =>
    whenAvailable("contact_directory_due", () => read(query, due));
  if (values.view === "callback") {
    const query = {
      ...contactFiltersFrom(values, person.id, filters.after),
      limit: directoryLimit(values),
    };
    const directory = await withDue(query, true);
    if (directory) return { applied: values, query, directory };
  }
  const { applied, query } = directoryQuery(person, filters, values, statuses);
  // The list counts the contacts to call back in every view. The page of a contact does not.
  const directory =
    (contact === undefined ? await withDue(query, false) : undefined) ??
    (await whenAvailable("contact_directory_for", () => read(query)));
  return { applied, query, directory };
}

export function readListFor(
  person: PersonActor,
  filters: ContactFilters,
  values?: FilterValues,
): Promise<ContactList | undefined> {
  return asPerson(async (pool, companyId) => {
    const [sites, places, statuses, bundles] = await Promise.all([
      readSites(pool, companyId, person),
      readContactSites(pool, companyId, person),
      readContactStatuses(pool, companyId, person),
      values ? readBundles(pool, companyId, person) : Promise.resolve([] as Bundle[]),
    ]);
    const { applied, query, directory } = values
      ? await directoryFor(pool, companyId, person, filters, values, statuses)
      : { applied: undefined, query: filters, directory: undefined };
    // Home asks without a view: the contacts that the person worked on last.
    const recent = values
      ? undefined
      : await whenAvailable("contacts_recent", () =>
          readRecentContacts(pool, companyId, person, filters.limit ?? 6),
        );
    const page =
      directory ??
      (recent
        ? { rows: recent, next: null }
        : await readContactPage(pool, companyId, person, query));
    const from = applied?.person;
    const asked = { from: from ?? "", to: null, contacts: page.rows.map((row) => row.id) };
    const group =
      from && givesContacts(bundles)
        ? await readHandoverGroup(pool, companyId, person, asked).catch((error: unknown) => {
            if (absent(error, "contact_group_for")) return undefined;
            throw error;
          })
        : undefined;
    return {
      ...(group ? { group } : {}),
      ...(directory ? { directory } : {}),
      rows: page.rows,
      next: page.next,
      sites,
      canAdd: places.length > 0,
      statuses,
      canRead: values ? bundlesOffer(bundles, "contact", "read", []) : true,
      canUpdateStatus: bundlesOffer(bundles, "contact", "update", ["status"]),
      ...(applied === undefined ? {} : { values: applied }),
    };
  });
}

/** Read neighbours from the same masked list, even across a page boundary. */
export function readNeighbours(person: PersonActor, contact: string, from: unknown) {
  const back = contactListReturn(typeof from === "string" ? from : "");
  const params = new URLSearchParams(back.split("?")[1]);
  const { filters, values } = readContactFilters(Object.fromEntries(params), person.id);
  return asPerson(async (pool, companyId) => {
    const statuses = savedViewStatus(values)
      ? await readContactStatuses(pool, companyId, person)
      : [];
    const { directory } = await directoryFor(
      pool,
      companyId,
      person,
      filters,
      values,
      statuses,
      contact,
    );
    return directory ? { back, ...directory } : undefined;
  });
}

/** What the form of a new contact offers. */
export interface NewContactOffer {
  /** The sites where the person may place a new contact. */
  readonly sites: readonly Site[];
  /** The fields one bundle of the person's lets them write besides the name. */
  readonly fields: ReadonlySet<ContactField>;
}

export function readNewContactFor(person: PersonActor): Promise<NewContactOffer | undefined> {
  return asPerson(async (pool, companyId) => {
    const [sites, bundles] = await Promise.all([
      readContactSites(pool, companyId, person),
      readBundles(pool, companyId, person),
    ]);
    return { sites, fields: creatableFields(bundles) };
  });
}

/** Files on a contact, and whether the page may offer the attach form. */
export interface ContactFilesPart {
  readonly available: boolean;
  readonly rows: readonly ContactFileRow[];
  readonly links: readonly ContactFileCapabilityRow[];
  /** A hint only: the database decides on every upload, link, removal and revocation. */
  readonly canAttach: boolean;
}

/**
 * Live files and live links on contact `id`. A contact the person cannot read
 * and one that does not exist are both an empty list. `canAttach` is not a
 * permission.
 */
export function readContactFilesFor(
  person: PersonActor,
  contactId: string,
): Promise<ContactFilesPart | undefined> {
  return asPerson(async (pool, companyId) => {
    if (!(await contactFilesAvailable(pool, companyId))) {
      return { available: false, rows: [], links: [], canAttach: false };
    }
    const [rows, links, bundles] = await Promise.all([
      readContactFiles(pool, companyId, person, contactId),
      readContactFileCapabilities(pool, companyId, person, contactId),
      readBundles(pool, companyId, person),
    ]);
    return {
      available: true,
      rows,
      links,
      canAttach: bundlesOffer(bundles, "contact", "update", ["files"]),
    };
  });
}

/** Contact `id` as the person may see it, or null when they may not (or it does not exist). */
export async function readContactFor(
  person: PersonActor,
  id: string,
): Promise<ContactDetail | null> {
  return (await asPerson((pool, companyId) => readContact(pool, companyId, person, id))) ?? null;
}

/** Where the contact went when it was merged, for a person who was filling in its fields. */
export async function readContactSurvivorFor(
  person: PersonActor,
  id: string,
): Promise<string | null> {
  return (
    (await whenAvailable("contact_survivor_for", () =>
      asPerson((pool, companyId) => readContactSurvivor(pool, companyId, person, id)),
    )) ?? null
  );
}

export async function canTakeCardFor(person: PersonActor, id: string) {
  try {
    return (await asPerson((pool, companyId) => canTakeCard(pool, companyId, person, id))) ?? false;
  } catch (error) {
    if (absent(error, "contact_card_take")) return false;
    throw error;
  }
}

/** Who can receive the contact and what stops, or null when this person cannot give it. */
export async function readContactHandoverFor(
  person: PersonActor,
  id: string,
  to: string | null,
): Promise<ContactHandover | null> {
  try {
    return (
      (await asPerson((pool, companyId) => readContactHandover(pool, companyId, person, id, to))) ??
      null
    );
  } catch (error) {
    // Before 0144 the page of a contact has no hand-over.
    if (absent(error, "contact_handover_for")) return null;
    throw error;
  }
}

/** What this person may correct of the contact, or null. */
export async function readContactDetailsFor(
  person: PersonActor,
  id: string,
): Promise<ContactDetailsOpen | null> {
  try {
    return (
      (await asPerson((pool, companyId) => readContactDetailsOpen(pool, companyId, person, id))) ??
      null
    );
  } catch (error) {
    // Before 0159 the page of a contact has no correction.
    const { code, message } = error as { code?: unknown; message?: string };
    if (code === "42883" && message?.includes("weft.contact_details_for(")) return null;
    throw error;
  }
}

/** Whether the address field suggests while the person writes. */
export async function readAddressSuggestions(actor: PersonActor): Promise<boolean> {
  const view = await asPerson((business, companyId) =>
    readAddressView({ business, companyId, actor }),
  );
  return view?.on ?? false;
}

/** Who has a contact that this person has just lost, or null. */
export async function readContactHolderFor(
  person: PersonActor,
  id: unknown,
): Promise<string | null> {
  return (
    (await asPerson((pool, companyId) => readContactHolder(pool, companyId, person, id))) ?? null
  );
}

export async function canReadContactFor(person: PersonActor, id: string): Promise<boolean> {
  return (
    (await asPerson((pool, companyId) => canReadContact(pool, companyId, person, id))) ?? false
  );
}

/** The links and candidate contacts the viewer may see from this contact. */
export async function readContactRelationsFor(
  person: PersonActor,
  id: string,
  search: string,
  after: string | null,
): Promise<ContactRelations | null> {
  return (
    (await asPerson((pool, companyId) =>
      readContactRelations(pool, companyId, person, id, search, after),
    )) ?? null
  );
}

/** The status of a contact's page: the contact's own, its history, and the statuses to choose from. */
export interface ContactStatusPart {
  readonly view: ContactStatusView;
  readonly statuses: readonly ContactStatus[];
}

/**
 * The status of contact `id` as the person may see it, or null when they may
 * not read it (the warehouse, say) or it cannot be read now.
 */
export async function readContactStatusFor(
  person: PersonActor,
  id: string,
): Promise<ContactStatusPart | null> {
  const part = await asPerson(async (pool, companyId) => {
    const [view, statuses] = await Promise.all([
      readContactStatus(pool, companyId, person, id),
      readContactStatuses(pool, companyId, person),
    ]);
    return view === null ? null : { view, statuses };
  });
  return part ?? null;
}

/** The possible duplicates of a contact's page and the merges into it. */
export interface ContactDuplicatesPart {
  readonly duplicates: ContactDuplicates;
  readonly merges: readonly ContactMerge[];
  /** The names of the sites where the person works with contacts, to say "at your site". */
  readonly ownSites: readonly string[];
}

/**
 * The possible duplicates of contact `id` and the merges into it, as the
 * person may learn of them, or null when they cannot be read now.
 */
export async function readContactDuplicatesFor(
  person: PersonActor,
  id: string,
): Promise<ContactDuplicatesPart | null> {
  const part = await asPerson(async (pool, companyId) => {
    const [duplicates, merges, places] = await Promise.all([
      readContactDuplicates(pool, companyId, person, id),
      readContactMerges(pool, companyId, person, id),
      readContactSites(pool, companyId, person),
    ]);
    return { duplicates, merges, ownSites: places.map((place) => place.name) };
  });
  return part ?? null;
}

/**
 * What the card of a contact offers for WhatsApp. `app` opens WhatsApp with the number, `inbox` is
 * the conversation in Weft when the company has a line for this person and contact, and `prefix`
 * says that only the international prefix of the number is missing.
 */
export async function readWhatsappFor(person: PersonActor, contact: ContactDetail) {
  const none = { app: null, inbox: null, prefix: false };
  if (!contact.channels.some(({ kind }) => kind === "phone")) return none;
  const read = await asPerson(async (pool, companyId) => {
    const [allowed, start] = await Promise.all([
      mayOpenWhatsapp(pool, companyId, person, contact.id),
      readConversationStart(pool, companyId, person, contact.id),
    ]);
    const href = whatsappHref(contact.channels);
    const inbox = whatsappInbox(start);
    return { app: allowed ? href : null, inbox, prefix: allowed && !href && !inbox };
  });
  return read ?? none;
}

export function readContactActivitiesFor(
  person: PersonActor,
  id: string,
  after: string | null,
  peoplePrefix: string,
) {
  return asPerson((pool, companyId) =>
    readContactActivities(pool, companyId, person, id, after, peoplePrefix),
  );
}

export function readAgendaFor(
  person: PersonActor,
  day: string | null,
  after: string | null,
  shop: string | null = null,
) {
  return asPerson((pool, companyId) => readAgenda(pool, companyId, person, day, after, shop));
}
