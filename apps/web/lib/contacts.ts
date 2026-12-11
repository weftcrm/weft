// SPDX-License-Identifier: AGPL-3.0-only
// Reading the forms and the filters of the contacts (slices S14 to S16). Pure checks,
// so they have unit tests. The checks of a value are those of @weft/core
// (contactInput, noteBody), which the database makes again; the pages show a
// refused form again with the reason only, never with the values typed.
import {
  type Bundle,
  CONTACT_FIELDS,
  CONTACT_LIMITS,
  type ContactChannel,
  type ContactField,
  type ContactFilters,
  ContactInputError,
  type ContactKind,
  type ContactProblem,
  type ContactRelationChange,
  type ContactSource,
  contactInput,
  contactRelationChange,
  type DuplicateCheck,
  type DuplicateProbe,
  type HiddenDuplicate,
  isContactKind,
  isContactSource,
  type NewContact,
  noteBody,
  type SeenDuplicate,
} from "@weft/core";
import type { Translate } from "../i18n/translate";

/** Where the contacts live in the app. */
export const CONTACTS_PATH = "/contacts";
/** The page that adds a contact. */
export const NEW_CONTACT_PATH = `${CONTACTS_PATH}/new`;

/** The page of contact `id`. */
export function contactPath(id: string): string {
  return `${CONTACTS_PATH}/${id}`;
}

/** What a form of the contacts says when it worked. */
export const CONTACT_DONE = [
  "created",
  "noted",
  "status",
  "merged",
  "unmerged",
  "relation",
  "attached",
  "linked",
  "removed",
  "revoked",
] as const;
export type ContactDone = (typeof CONTACT_DONE)[number];

/** Why a form of the contacts was refused. */
export const CONTACT_ERRORS = [
  "denied",
  "kind",
  "name",
  "source",
  "address",
  "site",
  "fields",
  "email",
  "phone",
  "note",
  "status",
  "merge",
  "relation",
  "failed",
  "disk_full",
  "disk_stale",
  "unavailable",
  "file_big",
  "file_count",
  "file_company",
  "file_type",
  "file_name",
  "file_empty",
  "file_links",
] as const;
export type ContactError = (typeof CONTACT_ERRORS)[number];

type Read<T> = { ok: true; value: T } | { ok: false; error: ContactError };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Control characters, which no name, address or number holds: a search loses them.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to remove them.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

const text = (form: FormData, name: string) => {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
};

/** The add picker submits a contact and one of its applicable types together. */
export function readRelationForm(contact: string, form: FormData): Read<ContactRelationChange> {
  const pair = form.get("pair");
  const choice = form.get("choice");
  if (
    (pair !== null && typeof pair !== "string") ||
    (choice !== null && typeof choice !== "string")
  ) {
    return { ok: false, error: "relation" };
  }
  const values = pair === null ? choice?.split(":") : pair.split(":");
  if (values !== undefined && values.length !== (pair === null ? 2 : 3)) {
    return { ok: false, error: "relation" };
  }
  const related = pair === null ? form.get("related") : values?.[0];
  const type = values?.at(-2) ?? null;
  const direction = values?.at(-1) || null;
  try {
    return {
      ok: true,
      value: contactRelationChange(contact, related, form.get("expectedRevision"), type, direction),
    };
  } catch (error) {
    if (error instanceof ContactInputError) return { ok: false, error: "relation" };
    throw error;
  }
}

/** The error key of a value core refused. */
function errorOf(problem: ContactProblem): ContactError {
  return problem === "contact" ? "failed" : problem;
}

/** A new contact from its form, checked as the database checks it; or the first problem. */
export function readContactForm(form: FormData): Read<NewContact> {
  const kind = text(form, "kind");
  const source = text(form, "source");
  const contact: NewContact = {
    kind: kind as ContactKind,
    name: text(form, "name"),
    siteId: text(form, "site"),
    ...(source === "" ? {} : { source: source as ContactSource }),
    address: text(form, "address"),
    email: text(form, "email"),
    phone: text(form, "phone"),
  };
  try {
    const checked = contactInput(contact);
    return {
      ok: true,
      value: {
        kind: checked.kind,
        name: checked.name,
        siteId: checked.siteId,
        ...(checked.source === null ? {} : { source: checked.source }),
        ...(checked.address === null ? {} : { address: checked.address }),
        ...(checked.email === null ? {} : { email: checked.email }),
        ...(checked.phone === null ? {} : { phone: checked.phone }),
      },
    };
  } catch (error) {
    if (error instanceof ContactInputError) return { ok: false, error: errorOf(error.problem) };
    throw error;
  }
}

/** The contact a note form names, or undefined when it names none. */
export function readNoteContact(form: FormData): string | undefined {
  const contact = text(form, "contact");
  return UUID.test(contact) ? contact.toLowerCase() : undefined;
}

/** A note for a contact from its form; or the problem. */
export function readNoteForm(form: FormData): Read<{ contact: string; body: string }> {
  const contact = readNoteContact(form);
  if (contact === undefined) return { ok: false, error: "failed" };
  try {
    return { ok: true, value: { contact, body: noteBody(text(form, "body")) } };
  } catch (error) {
    if (error instanceof ContactInputError) return { ok: false, error: "note" };
    throw error;
  }
}

type Query = Readonly<Record<string, string | string[] | undefined>>;

/** What the filter form of the list shows, as it was sent. */
export interface FilterValues {
  readonly search: string;
  readonly kind: ContactKind | "";
  readonly source: ContactSource | "";
  readonly site: string;
  /** A status of the company: its sub-statuses match too. */
  readonly status: string;
  readonly mine: boolean;
}

/** One value of the address of the list, or "" when it is missing or repeated. */
function one(query: Query, name: string): string {
  const value = query[name];
  return typeof value === "string" ? value : "";
}

/**
 * The filters of the list from the address of the page. A value that is not
 * one of the list (a kind, a source, a site or status id) is left out, as if it was not
 * sent; "mine" narrows to the contacts assigned to `me`; "after" is the
 * contact the page goes on after. The search loses its control characters.
 * The database applies each filter only to what the person sees.
 */
export function readContactFilters(
  query: Query,
  me: string,
): { filters: ContactFilters; values: FilterValues } {
  const search = one(query, "q").replace(CONTROLS, "").trim().slice(0, CONTACT_LIMITS.search);
  const after = one(query, "after");
  const kind = one(query, "kind");
  const source = one(query, "source");
  const site = one(query, "site");
  const status = one(query, "status");
  const mine = one(query, "mine") === "1";
  const values: FilterValues = {
    search,
    kind: isContactKind(kind) ? kind : "",
    source: isContactSource(source) ? source : "",
    site: UUID.test(site) ? site.toLowerCase() : "",
    status: UUID.test(status) ? status.toLowerCase() : "",
    mine: mine && UUID.test(me),
  };
  const filters: ContactFilters = {
    ...(values.search === "" ? {} : { search: values.search }),
    ...(values.kind === "" ? {} : { kind: values.kind }),
    ...(values.source === "" ? {} : { source: values.source }),
    ...(values.site === "" ? {} : { siteId: values.site }),
    ...(values.status === "" ? {} : { statusId: values.status }),
    ...(values.mine ? { assigneeId: me.toLowerCase() } : {}),
    ...(UUID.test(after) ? { after: after.toLowerCase() } : {}),
  };
  return { filters, values };
}

/**
 * The address of the list with the filters of `values`, going on after
 * contact `after` when given: the next page, or the first one without it.
 */
export function listPath(values: FilterValues, after?: string): string {
  const query = new URLSearchParams();
  if (values.search !== "") query.set("q", values.search);
  if (values.kind !== "") query.set("kind", values.kind);
  if (values.source !== "") query.set("source", values.source);
  if (values.site !== "") query.set("site", values.site);
  if (values.status !== "") query.set("status", values.status);
  if (values.mine) query.set("mine", "1");
  if (after !== undefined) query.set("after", after);
  const text = query.toString();
  return text === "" ? CONTACTS_PATH : `${CONTACTS_PATH}?${text}`;
}

/**
 * Where a channel leads: a message to that one email address, or a number to
 * call. The local part of the address is escaped, so the characters an
 * address may hold (? # & = / % +) stay part of it and never become the
 * headers or the fragment of the link.
 */
export function channelHref(channel: Pick<ContactChannel, "kind" | "value">): string {
  if (channel.kind === "phone") return `tel:${channel.value.replace(/[^+0-9]/g, "")}`;
  const at = channel.value.lastIndexOf("@");
  const local = channel.value.slice(0, at);
  const domain = channel.value.slice(at + 1);
  return `mailto:${encodeURIComponent(local)}@${encodeURIComponent(domain)}`;
}

/** Whether the list is narrowed by any filter. */
export function filtered(values: FilterValues): boolean {
  return (
    values.search !== "" ||
    values.kind !== "" ||
    values.source !== "" ||
    values.site !== "" ||
    values.status !== "" ||
    values.mine
  );
}

/**
 * The fields that a bundle creating contacts with a name also names, so the
 * form of a new contact offers them. Only a hint for the form: the database
 * admits the call only when one single bundle covers every field written.
 */
export function creatableFields(bundles: readonly Bundle[]): ReadonlySet<ContactField> {
  const fields = new Set<ContactField>();
  for (const bundle of bundles) {
    if (bundle.resource !== "contact" || bundle.operation !== "create") continue;
    if (!bundle.fields.includes("name")) continue;
    for (const field of CONTACT_FIELDS) if (bundle.fields.includes(field)) fields.add(field);
  }
  return fields;
}

/** What the form of a new contact sends to the duplicate check: the values as typed. */
export function readDuplicateProbe(form: FormData): DuplicateProbe {
  return { name: text(form, "name"), email: text(form, "email"), phone: text(form, "phone") };
}

/** What the form of a new contact shows before it adds one that may exist already. */
export interface DuplicateWarning {
  /** The contacts the person sees, each a link to its page. */
  readonly seen: readonly { readonly href: string; readonly label: string }[];
  /** What the person may learn of one they do not see, or that the check did not run. */
  readonly notes: readonly string[];
}

/** One contact the person sees, as a line: its name, site and assignee as they read them. */
export function seenDuplicateLabel(t: Translate, seen: SeenDuplicate): string {
  const hidden = t("contacts.hidden");
  return t("contacts.duplicates.seen.item", {
    name: seen.name ?? hidden,
    site: seen.siteName ?? hidden,
    assignee: seen.assigneeName ?? hidden,
  });
}

/**
 * What the person may learn of a contact they do not see: at another site,
 * or at one of theirs (`ownSites`, by name), with its assignee; only that it
 * exists when the database names no site or no assignee.
 */
export function hiddenDuplicateLine(
  t: Translate,
  hidden: HiddenDuplicate,
  ownSites: readonly string[],
): string {
  if (hidden.siteName === null || hidden.assigneeName === null) {
    return t("contacts.duplicates.hidden");
  }
  const values = { site: hidden.siteName, assignee: hidden.assigneeName };
  return ownSites.includes(hidden.siteName)
    ? t("contacts.duplicates.here", values)
    : t("contacts.duplicates.elsewhere", values);
}

/**
 * The warning of the form of a new contact for `check`, or null when there is
 * nothing to say: no possible duplicate, or a session that ended (the server
 * refuses the form itself then).
 */
export function duplicateWarning(
  t: Translate,
  check: DuplicateCheck,
  ownSites: readonly string[],
): DuplicateWarning | null {
  if (check.state === "denied") return null;
  if (check.state === "limited") return { seen: [], notes: [t("contacts.duplicates.limited")] };
  if (check.seen.length === 0 && check.elsewhere === null) return null;
  return {
    seen: check.seen.map((seen) => ({
      href: contactPath(seen.id),
      label: seenDuplicateLabel(t, seen),
    })),
    notes: check.elsewhere === null ? [] : [hiddenDuplicateLine(t, check.elsewhere, ownSites)],
  };
}

/** The two contacts a form of a merge names: the one that stays and the absorbed one. */
export function readMergeForm(
  form: FormData,
): { ok: true; value: { contact: string; absorbed: string } } | { ok: false } {
  const contact = readNoteContact(form);
  const absorbed = text(form, "absorbed");
  if (contact === undefined || !UUID.test(absorbed)) return { ok: false };
  return { ok: true, value: { contact, absorbed: absorbed.toLowerCase() } };
}
