// SPDX-License-Identifier: AGPL-3.0-only
// Reading the forms and the filters of the contacts (slices S14 to S16). Pure checks,
// so they have unit tests. The checks of a value are those of @weft/core
// (contactInput, noteBody), which the database makes again; the pages show a
// refused form again with the reason only, never with the values typed.
import {
  type Bundle,
  bundlesOffer,
  CONTACT_FIELDS,
  CONTACT_LIMITS,
  type ContactChannel,
  type ContactDetailChange,
  type ContactDetailField,
  type ContactField,
  type ContactFilters,
  ContactInputError,
  type ContactKind,
  type ContactProblem,
  type ContactRelationChange,
  type ContactSource,
  type ContactStatus,
  contactInput,
  contactRelationChange,
  type DuplicateCheck,
  type DuplicateProbe,
  type GroupResult,
  HANDOVER_FAMILY_LIMIT,
  HANDOVER_GROUP_LIMIT,
  HANDOVER_STOPS,
  type HandoverGroup,
  type HandoverInput,
  type HiddenDuplicate,
  isContactKind,
  isContactSource,
  type NewContact,
  noteBody,
  type ReadyContactStatus,
  type SeenDuplicate,
  TAKE_LIMIT,
  type TakeMarks,
  type TakeOffer,
  type TakeResult,
  takeMarks,
} from "@weft/core";
import type { Translate } from "../i18n/translate";
import { logPrefix } from "./contact-log";

/** Where the contacts live in the app. */
export const CONTACTS_PATH = "/contacts";
/** The page that adds a contact. */
export const NEW_CONTACT_PATH = `${CONTACTS_PATH}/new`;

/** The page of contact `id`. */
export function contactPath(id: string): string {
  return `${CONTACTS_PATH}/${id}`;
}

/** Keep the filtered list with its links without mixing filters and form answers. */
export function contactInList(id: string, from: string): string {
  return from === CONTACTS_PATH
    ? contactPath(id)
    : `${contactPath(id)}?from=${encodeURIComponent(from)}`;
}

/** What a form of the contacts says when it worked. */
export const CONTACT_DONE = [
  "created",
  "noted",
  "status",
  "merged",
  "joined",
  "unmerged",
  "relation",
  "attached",
  "linked",
  "removed",
  "revoked",
  "handed_over",
  "taken",
  "corrected",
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
  "merge_sales_off",
  "merge_quote",
  "merge_quote_email",
  "merge_accepted",
  "relation",
  "passed",
  "family",
  "stays",
  "spent",
  "changed",
  "held",
  "kind_closed",
  "failed",
  "disk_full",
  "disk_stale",
  "unavailable",
  "file_big",
  "file_count",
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

/** Who gives the contact, who receives it and the relatives, all in one value; undefined for a broken form. */
export function readHandoverForm(form: FormData): HandoverInput | undefined {
  const [from, to] = [text(form, "from"), text(form, "to")];
  const members = text(form, "family");
  const family = (members ? members.split(",") : []).map((member) => {
    const [id = "", holder = ""] = member.split(":");
    return { id, from: holder };
  });
  const ids = [from, to, ...family.flatMap((member) => [member.id, member.from])];
  if (family.length > HANDOVER_FAMILY_LIMIT || !ids.every((id) => UUID.test(id))) return undefined;
  return { from, to, reason: "given", family };
}

const WAS = /^was:((name|kind|source|address|email|phone)(?::([0-9a-f-]{36}))?)$/;

/** Every field of the form of a correction, with the value the person read ("was:" and its name). */
export function readDetailsForm(form: FormData): ContactDetailChange[] {
  return [...form].flatMap(([key, was]) => {
    const [, name, field, id] = WAS.exec(key) ?? [];
    if (name === undefined || typeof was !== "string" || !form.has(name)) return [];
    return [
      {
        field: field as ContactDetailField,
        ...(id === undefined ? {} : { id }),
        from: was || null,
        to: text(form, name),
      },
    ];
  });
}

/** The probes of a correction: only what is new, one for each address or number. */
export function readDetailsProbes(form: FormData): DuplicateProbe[] {
  const fresh = (kind: ContactDetailField) =>
    readDetailsForm(form)
      .filter(({ field, from, to }) => field === kind && to && to !== from)
      .map(({ to }) => to as string);
  const [names, emails, phones] = [fresh("name"), fresh("email"), fresh("phone")];
  return Array.from({ length: Math.max(names.length, emails.length, phones.length) }, (_, at) => ({
    name: names[at] ?? "",
    email: emails[at] ?? "",
    phone: phones[at] ?? "",
  }));
}

/** A note for a contact from its form; or the problem. */
export function readNoteForm(form: FormData): Read<{ contact: string; body: string }> {
  const contact = readNoteContact(form);
  if (contact === undefined) return { ok: false, error: "failed" };
  try {
    // Validate the text before adding the label so a blank log stays invalid.
    const body = noteBody(text(form, "body"));
    const prefix = logPrefix(text(form, "log"));
    return { ok: true, value: { contact, body: prefix ? noteBody(prefix + body) : body } };
  } catch (error) {
    if (error instanceof ContactInputError) return { ok: false, error: "note" };
    throw error;
  }
}

type Query = Readonly<Record<string, string | string[] | undefined>>;

/**
 * Saved views of the list. "all" is the whole page the person may see.
 * "mine" is the contacts assigned to them. "callback" is the contacts with an
 * open task whose day has come, or with a call planned for today. "customers"
 * is the ready status Customer. A view never invents a column: it only
 * narrows what the list already has.
 */
export const CONTACT_VIEWS = ["all", "mine", "callback", "customers"] as const;
export type ContactView = (typeof CONTACT_VIEWS)[number];

/** How many contacts one bulk change of status may name: one page of the list. */
export const BULK_STATUS_LIMIT = 200;

/** What the filter form of the list shows, as it was sent. */
export interface FilterValues {
  readonly search: string;
  readonly kind: ContactKind | "";
  readonly source: ContactSource | "";
  readonly site: string;
  /** A status of the company: its sub-statuses match too. */
  readonly status: string;
  readonly mine: boolean;
  /** Whose contacts, from the Team page. "Mine" wins over it. */
  readonly person?: string | undefined;
  readonly view: ContactView;
  readonly descending?: true | undefined;
}

// "callback" is a status only on a database without weft.contact_directory_due.
const VIEW_STATUS: Partial<Record<ContactView, ReadyContactStatus>> = {
  callback: "in_contact",
  customers: "customer",
};

/** Only an implicit status needs the company's status list to resolve it. */
export function savedViewStatus(values: FilterValues): ReadyContactStatus | undefined {
  return values.status === "" ? VIEW_STATUS[values.view] : undefined;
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
  const person = one(query, "person");
  const viewName = one(query, "view");
  const view: ContactView = (CONTACT_VIEWS as readonly string[]).includes(viewName)
    ? (viewName as ContactView)
    : "all";
  // "Mine" is the saved view and the checkbox. Either one narrows to `me`.
  const mine = (one(query, "mine") === "1" || view === "mine") && UUID.test(me);
  const values: FilterValues = {
    search,
    kind: isContactKind(kind) ? kind : "",
    source: isContactSource(source) ? source : "",
    site: UUID.test(site) ? site.toLowerCase() : "",
    status: UUID.test(status) ? status.toLowerCase() : "",
    mine,
    ...(!mine && UUID.test(person) ? { person: person.toLowerCase() } : {}),
    view,
    ...(one(query, "sort") === "desc" ? { descending: true } : {}),
  };
  return {
    filters: contactFiltersFrom(values, me, UUID.test(after) ? after : undefined),
    values,
  };
}

/** The filters the database reads, from the values the list shows. */
export function contactFiltersFrom(
  values: FilterValues,
  me: string,
  after?: string,
): ContactFilters {
  return {
    ...(values.search === "" ? {} : { search: values.search }),
    ...(values.kind === "" ? {} : { kind: values.kind }),
    ...(values.source === "" ? {} : { source: values.source }),
    ...(values.site === "" ? {} : { siteId: values.site }),
    ...(values.status === "" ? {} : { statusId: values.status }),
    ...(values.person ? { assigneeId: values.person } : {}),
    ...(values.mine ? { assigneeId: me.toLowerCase() } : {}),
    ...(after !== undefined && UUID.test(after) ? { after: after.toLowerCase() } : {}),
  };
}

/**
 * The saved view, as a status the company already has. An explicit status
 * wins. A missing ready status adds nothing: the view then shows the same
 * rows as All, and the page does not invent a status.
 */
export function applySavedView(
  values: FilterValues,
  statuses: readonly Pick<ContactStatus, "id" | "readyKey" | "parentId">[],
): FilterValues {
  const key = savedViewStatus(values);
  if (key === undefined) return values;
  const status =
    statuses.find((item) => item.readyKey === key && item.parentId === null) ??
    statuses.find((item) => item.readyKey === key);
  return status === undefined ? values : { ...values, status: status.id };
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
  else if (values.person) query.set("person", values.person);
  if (values.view !== "all") query.set("view", values.view);
  if (values.descending) query.set("sort", "desc");
  if (after !== undefined) query.set("after", after);
  const text = query.toString();
  return text === "" ? CONTACTS_PATH : `${CONTACTS_PATH}?${text}`;
}

/** The list at saved view `view`, on its first page, without a status chosen by hand. */
export function viewPath(values: FilterValues, view: ContactView): string {
  return listPath({ ...values, view, mine: view === "mine", status: "" });
}

const LIST_QUERY = new Set([
  "q",
  "kind",
  "source",
  "site",
  "status",
  "mine",
  "person",
  "after",
  "view",
  "sort",
]);

/**
 * A return address for a form on the list: only this app's contacts list,
 * and only the filters the list itself writes. Anything else is the list.
 */
export function contactListReturn(value: string): string {
  if (!value.startsWith("/contacts") || value.startsWith("//") || value.includes("\\")) {
    return CONTACTS_PATH;
  }
  const path = value.split("#")[0] ?? "";
  if (path.includes("://")) return CONTACTS_PATH;
  let url: URL;
  try {
    url = new URL(path, "http://localhost");
  } catch {
    return CONTACTS_PATH;
  }
  if (url.origin !== "http://localhost" || url.pathname !== "/contacts") return CONTACTS_PATH;
  for (const key of url.searchParams.keys()) {
    if (!LIST_QUERY.has(key)) return CONTACTS_PATH;
  }
  const search = url.searchParams.toString();
  return search === "" ? CONTACTS_PATH : `${CONTACTS_PATH}?${search}`;
}

/**
 * The contacts and the status a bulk form names, after the person confirms.
 * More than one page, a missing confirmation, or a status that is not an id
 * is refused. The database still decides each contact.
 */
export function readBulkStatusForm(
  form: FormData,
): Read<{ contacts: readonly string[]; status: string }> {
  if (form.get("confirm") !== "1") return { ok: false, error: "status" };
  const status = text(form, "status");
  if (!UUID.test(status)) return { ok: false, error: "status" };
  const contacts = new Set<string>();
  for (const value of form.getAll("contact")) {
    if (typeof value !== "string" || !UUID.test(value)) continue;
    const id = value.toLowerCase();
    if (contacts.has(id)) continue;
    if (contacts.size >= BULK_STATUS_LIMIT) return { ok: false, error: "failed" };
    contacts.add(id);
  }
  if (contacts.size === 0) return { ok: false, error: "failed" };
  return { ok: true, value: { contacts: [...contacts], status: status.toLowerCase() } };
}

/**
 * Bulk actions the list may offer. Deleting a contact has no operation the
 * database carries out, so it stays off even when a grant mentions it. The
 * others are only hints: the database decides again.
 */
export function bulkActionsFor(offer: { readonly status: boolean; readonly assign: boolean }): {
  readonly status: boolean;
  readonly assign: boolean;
  readonly delete: false;
} {
  return { ...offer, delete: false };
}

/** Whether a bundle gives the contacts of other people: that of the owner or of a site's manager. */
export function givesContacts(bundles: readonly Bundle[]): boolean {
  return bundlesOffer(
    bundles.filter((bundle) => bundle.scope !== "own"),
    "contact",
    "update",
    ["assignee"],
  );
}

/** The contacts of one colleague that the form gives to another; undefined for a broken form. */
export function readGroupForm(
  form: FormData,
): { from: string; to: string; contacts: readonly string[] } | undefined {
  const [from, to] = [text(form, "from"), text(form, "to")];
  const contacts = form.getAll("contact").map(String);
  if (contacts.length === 0 || contacts.length > HANDOVER_GROUP_LIMIT) return undefined;
  if (![from, to, ...contacts].every((id) => UUID.test(id))) return undefined;
  return { from, to, contacts };
}

/** What the dialog of a group says: what stops, before (`to`), then what passed. */
export interface GroupAnswer {
  readonly heading: string;
  readonly lines: readonly string[];
  /** Each contact that stays, by name, and why. */
  readonly stayed: readonly string[];
  /** Who receives them, while there is something to confirm. */
  readonly to?: string;
}

const stayedLines = (
  t: Translate,
  person: string,
  stayed: GroupResult["stayed"],
): readonly string[] =>
  stayed.map(({ name, why, holder }) => {
    const reason =
      why === "passed"
        ? t("contacts.group.why.passed", { person: holder ?? t("contacts.group.someone") })
        : t(`contacts.group.why.${why}`, { person });
    return `${name ?? t("contacts.hidden")}: ${reason}`;
  });

export function groupOffer(
  t: Translate,
  view: HandoverGroup,
  to: string,
  asked: number,
): GroupAnswer {
  const person = view.receiver ?? t("contacts.hidden");
  const ready = view.contacts.flatMap((contact) => (contact.why ? [] : contact));
  const stops = HANDOVER_STOPS.filter((stop) => ready.some((item) => item.stops.includes(stop)));
  const text = stops.map((stop) => t(`contacts.give.stops.${stop}`, { person }));
  if (ready.length > 0 && text.length === 0) text.push(t("contacts.give.nothing"));
  return {
    heading: t("contacts.give.to", { person }),
    lines: [...text, ...goneLine(t, asked - view.contacts.length)],
    stayed: stayedLines(
      t,
      person,
      view.contacts.flatMap((contact) => (contact.why ? contact : [])),
    ),
    ...(ready.length === 0 ? {} : { to }),
  };
}

export function groupResult(t: Translate, result: GroupResult): GroupAnswer {
  const person = result.receiver ?? t("contacts.hidden");
  return {
    heading: t("contacts.group.passed", { person, count: result.passed }),
    lines: goneLine(t, result.gone),
    stayed: stayedLines(t, person, result.stayed),
  };
}

const goneLine = (t: Translate, count: number) =>
  count === 0 ? [] : [t("contacts.group.gone", { count })];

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

/**
 * The address that opens WhatsApp with the first number of the contact that says its country, or
 * null. A number without the international prefix does not: Weft does not guess the country.
 */
export function whatsappHref(channels: readonly Pick<ContactChannel, "kind" | "value">[]) {
  for (const { kind, value } of channels) {
    const [, digits] = /^(?:\+|00)([1-9]\d{7,14})$/.exec(value.replace(/[^+0-9]/g, "")) ?? [];
    if (kind === "phone" && digits) return `https://wa.me/${digits}`;
  }
  return null;
}

/** Whether the list is narrowed by any filter. */
export function filtered(values: FilterValues): boolean {
  return (
    values.search !== "" ||
    values.kind !== "" ||
    values.source !== "" ||
    values.site !== "" ||
    values.status !== "" ||
    values.mine ||
    values.person !== undefined ||
    values.view !== "all"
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

/** The line on the restricted activities that stay with who had the contact; none when there are none. */
export function staysText(t: Translate, count: number): string[] {
  if (count === 0) return [];
  return [t(count === 1 ? "contacts.give.stays.one" : "contacts.give.stays.many", { count })];
}

/** What the form of a new contact shows before it adds one that may exist already. */
export interface DuplicateWarning {
  /** The contacts the person sees, each a link to its page. */
  readonly seen: readonly { readonly href: string; readonly label: string }[];
  /** What the person may learn of one they do not see, or that the check did not run. */
  readonly notes: readonly string[];
  /** One of them is of a colleague, and the person may take it over. */
  readonly take?: boolean;
  /** Nothing was compared: the person spent their budget of checks. */
  readonly limited?: true;
}

/** The confirmation of taking a contact over, or why it cannot be taken. */
export type TakeAnswer =
  | {
      /** Marks of what the person reads here. No contact is ever named. */
      readonly seen: TakeMarks;
      readonly text: string;
      /** The box for the relatives, when there are any. */
      readonly family: { readonly label: string; readonly closed: string | null } | null;
    }
  | { readonly refused: string };

export function takeAnswer(
  t: Translate,
  answer: TakeOffer | Exclude<TakeResult, { state: "taken" }> | null,
): TakeAnswer {
  if (answer === null) return { refused: t("contacts.take.denied") };
  if (answer.state === "ready") {
    const { person, family } = answer;
    const label = t("contacts.take.family", { count: family?.length ?? 0 });
    return {
      seen: takeMarks(answer),
      text: t("contacts.take.text", { person }),
      family:
        family === null
          ? { label: t("contacts.give.family"), closed: t("contacts.take.family.unavailable") }
          : family.length > 0
            ? { label, closed: null }
            : null,
    };
  }
  if (answer.state === "passed") {
    return { refused: t("contacts.error.passed", { person: answer.person }) };
  }
  return {
    refused:
      answer.state === "limited"
        ? t("contacts.duplicates.limited")
        : answer.state === "family"
          ? t("contacts.error.family")
          : t(`contacts.take.${answer.state}`, { limit: TAKE_LIMIT }),
  };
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
  if (check.state === "limited") {
    return { seen: [], notes: [t("contacts.duplicates.limited")], limited: true };
  }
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
