// SPDX-License-Identifier: AGPL-3.0-only
import { type RecordPolicy, recordPolicy } from "./authorize.ts";
// The contacts of a company (slice S14): the people and companies it works
// with, their email addresses and phone numbers, and the notes people write
// about them.
//
// Everything here runs on a pool of weft_business (createPool with
// BUSINESS_ROLE), which holds no privilege on any table: it reaches the
// contacts only through functions of the database that answer for a person
// (migration 0015).
//
// Every read proves the session of the person who reads (the viewer) in its
// transaction, and the database answers with what that person's bundles cover
// and nothing else: a contact no bundle reaches is not listed (and reads as
// missing on its own), a field no matching bundle names comes back empty with
// its name in `hidden`, and the filters apply only to what the viewer sees.
// The viewer is the person of the session, never a parameter. Nothing here
// filters or hides on its own.
//
// Every change is an action the person runs in their own name, through the
// action registry: core.contact.created@1 creates a contact assigned to that
// person at one of their sites, and core.contact.note_added@1 adds their note
// to a contact. The database admits each call only when one single bundle of
// the person's roles covers it, and admits it again where the change is made.

import { createHash, randomUUID } from "node:crypto";
import { domainToASCII, domainToUnicode } from "node:url";
import { CONTACT_SLOTS } from "@weft/plugin-manifest";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError } from "./audit.ts";
import { withCompany } from "./context.ts";
import {
  authorize,
  CONTACT_CREATED_REF,
  CONTACT_NOTE_ADDED_REF,
  CONTACT_WHATSAPP_OPENED_REF,
  performAction,
} from "./core-actions.ts";
import { proveCredential } from "./credentials.ts";
import type { Site } from "./team.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Control characters: a name or an address is one line of plain text.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to remove them.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;
// An email address is one single mailbox: a local part of the plain ASCII
// characters of RFC 5322 (dot-atom, at most 64), an @ and a domain of DNS
// labels (letters, digits and hyphens, at most 63 each, at most 253 in all).
// No quotes, comments, brackets, commas or semicolons: a list or a name is not
// an address, and a link to it could not mean a different one. A local part
// in another script (SMTPUTF8) and a quoted one are not taken. A domain
// written in another script is kept in its ASCII form (IDNA, as URLs do),
// label by label. The check of weft.contact_channels (migration 0015) takes
// the same shape in ASCII.
const EMAIL_LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const EMAIL_LOCAL = 64;
const DOMAIN_LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_DOMAIN = 253;
// How a domain may be written: ASCII letters, digits, hyphens and dots, and
// the characters of other scripts; never an ASCII delimiter, a space or a
// control character, which the conversion to ASCII would drop or misread.
const DOMAIN_WRITTEN = /^[A-Za-z0-9.\-\u00a1-\u{10ffff}]+$/u;
// The dots that separate the labels of a domain (UTS 46).
const DOMAIN_DOTS = /[.\u3002\uff0e\uff61]/;
// The characters IDNA ignores, which the ASCII form would drop without a
// word: a soft hyphen, a zero width space, a variation selector. The two
// joiners are not among them: IDNA keeps one where its script needs it and
// refuses it elsewhere.
const IGNORED = /(?![\u200c\u200d])\p{Default_Ignorable_Code_Point}/u;
const ASCII = /^\p{ASCII}*$/u;
// A note: not only blank characters (those String.prototype.trim() removes),
// and no control character but tab and line breaks. The check of weft.notes
// (migration 0015) is the same.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to find them.
const NOTE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const PHONE = /^\+?[0-9][0-9 ()./-]*[0-9]$/;

/** A contact is a person or a company. */
export const CONTACT_KINDS = Object.freeze(["person", "company"] as const);
export type ContactKind = (typeof CONTACT_KINDS)[number];

/**
 * Where a contact came from: the keys of weft_meta.contact_sources (migration
 * 0015), in their order. The interface translates them.
 */
export const CONTACT_SOURCES = Object.freeze([
  "website",
  "walk_in",
  "phone_call",
  "referral",
  "event",
  "advertising",
  "other",
] as const);
export type ContactSource = (typeof CONTACT_SOURCES)[number];

/** The fields of the resource "contact" the grants name, sorted (weft_meta.resource_fields). */
export const CONTACT_FIELDS = Object.freeze([
  "address",
  "email",
  "name",
  "notes",
  "phone",
  "source",
  "status",
] as const);
export type ContactField = (typeof CONTACT_FIELDS)[number];

/** The longest values the database keeps (migration 0015). */
export const CONTACT_LIMITS = Object.freeze({
  name: 200,
  address: 500,
  email: 254,
  phone: 40,
  note: 10_000,
  search: 200,
  /** The most rows one list returns. */
  list: 500,
});

/** How many contacts a list returns when it is not told. */
export const CONTACT_LIST_SIZE = 200;

/**
 * The slots of the detail page of a contact, where plugins add their views
 * (S27 renders them; the manifest of a plugin names them).
 */
export { CONTACT_SLOTS };
export type ContactSlot = (typeof CONTACT_SLOTS)[number];

export function isContactKind(value: unknown): value is ContactKind {
  return typeof value === "string" && (CONTACT_KINDS as readonly string[]).includes(value);
}

export function isContactSource(value: unknown): value is ContactSource {
  return typeof value === "string" && (CONTACT_SOURCES as readonly string[]).includes(value);
}

/** A contact as the viewer may see it in a list. */
export interface ContactRow {
  readonly id: string;
  readonly kind: ContactKind;
  /** Empty (null) when no bundle that reaches this contact names the field. */
  readonly name: string | null;
  readonly source: ContactSource | null;
  readonly siteId: string;
  /** Null when the viewer may not read the name of the site. */
  readonly siteName: string | null;
  readonly assigneeId: string;
  /** Null when the viewer may not read the name of that person. */
  readonly assigneeName: string | null;
  /** The first email address, when the viewer may read the field. */
  readonly email: string | null;
  /** The first phone number, when the viewer may read the field. */
  readonly phone: string | null;
  /** Its status (S15, contact-statuses.ts), when the viewer may read the field. */
  readonly statusId: string | null;
  readonly createdAt: Date;
  /** The fields withheld from this row. */
  readonly hidden: readonly string[];
}

/** An email address or a phone number of a contact. */
export interface ContactChannel {
  readonly id: string;
  readonly kind: "email" | "phone";
  readonly value: string;
}

/** A note about a contact. */
export interface ContactNote {
  readonly id: string;
  readonly body: string;
  /** Null when the note was imported and nobody recorded its author. */
  readonly authorId: string | null;
  /** Null when there is no author, or the viewer may not read the name. */
  readonly authorName: string | null;
  readonly createdAt: Date;
}

/** A contact as the viewer may see it on its own page. */
export interface ContactDetail {
  readonly id: string;
  readonly kind: ContactKind;
  readonly name: string | null;
  readonly source: ContactSource | null;
  readonly address: string | null;
  readonly siteId: string;
  readonly siteName: string | null;
  readonly assigneeId: string;
  readonly assigneeName: string | null;
  /** Null when the contact was imported and nobody recorded who added it. */
  readonly createdById: string | null;
  readonly createdByName: string | null;
  readonly createdAt: Date;
  readonly hidden: readonly string[];
  /** Whether one bundle of the viewer adds notes to this contact. A hint: the database decides. */
  readonly canNote: boolean;
  /** Only the kinds whose field the viewer may read. */
  readonly channels: readonly ContactChannel[];
  /** Newest first; empty when the viewer may not read the notes. */
  readonly notes: readonly ContactNote[];
}

/** What narrows a list of contacts. Each one applies only to what the viewer sees. */
export interface ContactFilters {
  /** Part of the name, of an email address or of a phone number (its digits). */
  readonly search?: string;
  readonly kind?: ContactKind;
  readonly source?: ContactSource;
  readonly siteId?: string;
  /** Only the contacts assigned to this person. */
  readonly assigneeId?: string;
  /**
   * Only the contacts at this status or at one of its sub-statuses (S15),
   * among those whose status the viewer may read.
   */
  readonly statusId?: string;
  /**
   * Go on after this contact, in the order of the list. A contact the viewer
   * does not see, or one that does not exist, starts the list again.
   */
  readonly after?: string;
  /** 1 to CONTACT_LIMITS.list; CONTACT_LIST_SIZE when not given. */
  readonly limit?: number;
}

/** One page of a list of contacts. */
export interface ContactPage {
  readonly rows: readonly ContactRow[];
  /** The contact the next page goes on after; null when there is no more. */
  readonly next: string | null;
}

/** What creating a contact needs. Empty optional values are left out. */
export interface NewContact {
  readonly kind: ContactKind;
  readonly name: string;
  readonly siteId: string;
  readonly source?: ContactSource;
  readonly address?: string;
  readonly email?: string;
  readonly phone?: string;
}

/** The input of core.contact.created@1, normalized: absent values are null. */
export interface ContactInput {
  readonly kind: ContactKind;
  readonly name: string;
  readonly source: ContactSource | null;
  readonly address: string | null;
  readonly siteId: string;
  readonly email: string | null;
  readonly phone: string | null;
}

/**
 * The input of core.contact.created@1 as the registry records it: the values,
 * and the random seed the id of the contact derives from (contactIdFromSeed()).
 */
export interface ContactCreation extends ContactInput {
  readonly seed: string;
}

/** The input of core.contact.note_added@1. */
export interface NoteInput {
  readonly policy?: RecordPolicy;
  readonly body: string;
}

/**
 * Which part of a new contact or note is not acceptable; "merge" for a merge
 * of two contacts, or its undo, that the person may not make (duplicates.ts).
 */
export type ContactProblem =
  | "kind"
  | "name"
  | "source"
  | "address"
  | "site"
  | "fields"
  | "email"
  | "phone"
  | "note"
  | "contact"
  | "merge"
  | "merge_sales_off"
  | "merge_quote"
  | "merge_quote_email"
  | "merge_accepted"
  | "relation"
  | "passed"
  | "family"
  | "stays"
  | "changed"
  | "held"
  | "kind_closed";

/** A value the database would refuse, found before the call. */
export class ContactInputError extends TypeError {
  readonly problem: ContactProblem;
  constructor(problem: ContactProblem) {
    super(`the ${problem} of the contact is not acceptable`);
    this.name = "ContactInputError";
    this.problem = problem;
  }
}

function requireUuid(value: unknown, problem: ContactProblem): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new ContactInputError(problem);
  return value.toLowerCase();
}

/** One line of text, trimmed, with its inner runs of spaces kept as one. */
function line(value: unknown): string {
  return typeof value === "string" ? value.trim().replace(/\s+/g, " ") : "";
}

/**
 * One label of a domain in ASCII, in lowercase: an ASCII label as written, a
 * label in another script in its IDNA form (xn--...), as UTS 46 maps it (a
 * capital sigma becomes σ, never the final ς that lowercasing gives). Null
 * when it is not one label: a character IDNA disallows, a malformed xn--
 * label, or a hyphen first or last once read back.
 */
function asciiLabel(label: string): string | null {
  if (label === "") return null;
  const lower = ASCII.test(label) ? label.toLowerCase() : null;
  if (lower !== null && !lower.startsWith("xn--")) return lower;
  // Empty when IDNA disallows a character of the label.
  const ascii = domainToASCII(label);
  if (ascii === "" || ascii.includes(".")) return null;
  if (lower !== null && ascii !== lower) return null;
  // Read back, the label must be Unicode that converts to the same ASCII: an
  // xn-- label that does not decode is returned unchanged, so stays ASCII.
  // Equivalence is IDNA's own, never a casing of ours.
  const read = domainToUnicode(ascii);
  if (read === "" || ASCII.test(read) || domainToASCII(read) !== ascii) return null;
  if (read.startsWith("-") || read.endsWith("-")) return null;
  return ascii;
}

/** A domain of an email address in ASCII, label by label, or null when it is not one DNS can hold. */
function asciiDomain(written: string): string | null {
  // Refused before any conversion, which would drop or misread them: an ASCII
  // delimiter, a space or a control character, as written or once mapped to
  // its compatibility form (a fullwidth "?" is a "?"), and a character IDNA
  // ignores.
  if (!DOMAIN_WRITTEN.test(written) || !DOMAIN_WRITTEN.test(written.normalize("NFKC"))) {
    return null;
  }
  if (IGNORED.test(written)) return null;
  const labels: string[] = [];
  for (const label of written.split(DOMAIN_DOTS)) {
    // A character that maps to a dot (one dot leader, "1." in a circle) would
    // split a label where none is written.
    if (DOMAIN_DOTS.test(label.normalize("NFKC"))) return null;
    const ascii = asciiLabel(label);
    if (ascii === null || !DOMAIN_LABEL.test(ascii)) return null;
    labels.push(ascii);
  }
  const domain = labels.join(".");
  return domain.length > EMAIL_DOMAIN ? null : domain;
}

/**
 * An email address of a contact, trimmed and in lowercase, with its domain
 * in ASCII; or null when it is not one single mailbox of plain characters at
 * a domain DNS can hold (see EMAIL_LOCAL_PART and asciiDomain).
 */
export function normalizeContactEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const written = value.trim();
  const at = written.indexOf("@");
  if (at < 1 || at !== written.lastIndexOf("@")) return null;
  const local = written.slice(0, at);
  if (local.length > EMAIL_LOCAL || !EMAIL_LOCAL_PART.test(local)) return null;
  const domain = asciiDomain(written.slice(at + 1));
  if (domain === null) return null;
  const email = `${local.toLowerCase()}@${domain}`;
  return email.length > CONTACT_LIMITS.email ? null : email;
}

/**
 * A phone number of a contact, trimmed with its inner spaces kept as one, or
 * null when it is not one: digits, spaces and ( ) . / -, with an optional +
 * first, starting and ending with a digit.
 */
export function normalizeContactPhone(value: unknown): string | null {
  const phone = line(value);
  if (phone.length < 2 || phone.length > CONTACT_LIMITS.phone || !PHONE.test(phone)) return null;
  return phone;
}

/**
 * The name of a contact as it is kept: trimmed, every run of spaces (a tab,
 * a no-break space, any space \s matches) one plain space; or null when it is
 * empty, longer than CONTACT_LIMITS.name or holds a control character. The
 * duplicate check compares a name written by this same rule.
 */
export function normalizeContactName(value: unknown): string | null {
  const name = line(value);
  if (name === "" || name.length > CONTACT_LIMITS.name || CONTROL.test(name)) return null;
  return name;
}

/** The address of a contact on one line, null when empty, or a ContactInputError. */
export function contactAddress(value: unknown): string | null {
  const address = line(value);
  if (address.length > CONTACT_LIMITS.address || CONTROL.test(address)) {
    throw new ContactInputError("address");
  }
  return address || null;
}

/** The input of core.contact.created@1 for `contact`, or a ContactInputError. */
export function contactInput(contact: NewContact): ContactInput {
  if (!isContactKind(contact.kind)) throw new ContactInputError("kind");
  const name = normalizeContactName(contact.name);
  if (name === null) throw new ContactInputError("name");
  const siteId = requireUuid(contact.siteId, "site");
  let source: ContactSource | null = null;
  if (contact.source !== undefined && contact.source !== null && String(contact.source) !== "") {
    if (!isContactSource(contact.source)) throw new ContactInputError("source");
    source = contact.source;
  }
  const address = contactAddress(contact.address);
  let email: string | null = null;
  if (line(contact.email) !== "") {
    email = normalizeContactEmail(contact.email);
    if (email === null) throw new ContactInputError("email");
  }
  let phone: string | null = null;
  if (line(contact.phone) !== "") {
    phone = normalizeContactPhone(contact.phone);
    if (phone === null) throw new ContactInputError("phone");
  }
  return { kind: contact.kind, name, source, address, siteId, email, phone };
}

/**
 * The body of a note, trimmed, or a ContactInputError: a note of blank
 * characters only, with a control character other than tab and line breaks,
 * or longer than CONTACT_LIMITS.note characters (code points, as the database
 * counts them). Lines are kept.
 */
export function noteBody(value: unknown): string {
  if (typeof value !== "string" || NOTE_CONTROL.test(value)) throw new ContactInputError("note");
  const body = value.replace(/\r\n?/g, "\n").trim();
  if (body === "" || Array.from(body).length > CONTACT_LIMITS.note) {
    throw new ContactInputError("note");
  }
  return body;
}

/**
 * The id of the contact created from `seed`, as weft.contact_id_from_seed()
 * (migration 0015) derives it: the first 16 bytes of the SHA-256 of
 * "weft.contact:" and the seed in lowercase, as a version 8 id (RFC 9562).
 */
export function contactIdFromSeed(seed: string): string {
  if (typeof seed !== "string" || !UUID.test(seed)) throw new TypeError("a seed is a uuid");
  const digest = createHash("sha256")
    .update(`weft.contact:${seed.toLowerCase()}`, "utf8")
    .digest()
    .subarray(0, 16);
  digest[6] = ((digest[6] as number) & 0x0f) | 0x80;
  digest[8] = ((digest[8] as number) & 0x3f) | 0x80;
  const hex = digest.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Runs `work` in a transaction that first proves `viewer`'s session; a session
 * that is not a full one of that person is refused (42501). The database
 * checks the session again in each read.
 */
export async function asViewer<T>(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  return withCompany(pool, companyId, async (client) => {
    const proved = await proveCredential(client, viewer.credential);
    if (proved !== String(viewer.id).toLowerCase()) {
      throw new ViewerMismatchError();
    }
    return work(client);
  });
}

export class ViewerMismatchError extends Error {
  constructor() {
    super("the session is not the viewer's");
  }
}

function listSize(limit: number | undefined): number {
  if (limit === undefined) return CONTACT_LIST_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > CONTACT_LIMITS.list) {
    throw new RangeError(`a list of contacts holds 1 to ${CONTACT_LIMITS.list} rows`);
  }
  return limit;
}

function contactQuery(filters: ContactFilters) {
  const search =
    typeof filters.search === "string" ? filters.search.replace(CONTROLS, "").trim() : "";
  if (search.length > CONTACT_LIMITS.search) {
    throw new RangeError(`a search holds at most ${CONTACT_LIMITS.search} characters`);
  }
  // A search that is a whole address is also looked for in the form the
  // channels keep it, so info@caffè.example finds info@xn--caff-8oa.example.
  const email = search.includes("@") ? normalizeContactEmail(search) : null;
  if (filters.kind !== undefined && !isContactKind(filters.kind)) {
    throw new TypeError("unknown kind of contact");
  }
  if (filters.source !== undefined && !isContactSource(filters.source)) {
    throw new TypeError("unknown source of contact");
  }
  const siteId = filters.siteId === undefined ? null : requireUuid(filters.siteId, "site");
  const assigneeId =
    filters.assigneeId === undefined ? null : requireUuid(filters.assigneeId, "contact");
  const statusId = filters.statusId === undefined ? null : requireUuid(filters.statusId, "contact");
  const after = filters.after === undefined ? null : requireUuid(filters.after, "contact");
  return [
    search === "" ? null : search,
    email,
    filters.kind ?? null,
    filters.source ?? null,
    siteId,
    assigneeId,
    statusId,
    after,
  ];
}

/** One bounded page and counters, or the neighbours of a contact in the same order. */
export interface ContactDirectory extends ContactPage {
  readonly counts: {
    all: number;
    mine: number;
    callback: number;
    customers: number;
    /** The contacts to call back. Only when the read asked about them. */
    due?: number;
  };
  readonly total: number;
  readonly skipped: number;
  readonly previous: string | null;
  readonly position: number | null;
  readonly before: string | null;
  readonly after: string | null;
}

type DirectoryRow = Omit<ContactRow, "createdAt"> & { createdAt: string };
const directoryRow = (row: DirectoryRow): ContactRow => ({
  ...row,
  createdAt: new Date(row.createdAt),
});

/**
 * With `due` the answer also counts the contacts to call back: an open task
 * whose day has come, or a call planned for today without an outcome. True
 * keeps only those contacts.
 */
export async function readContactDirectory(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  filters: ContactFilters,
  descending: boolean,
  contact?: string,
  due?: boolean,
): Promise<ContactDirectory> {
  const values = [
    ...contactQuery(filters),
    listSize(filters.limit),
    descending,
    contact === undefined ? null : requireUuid(contact, "contact"),
    ...(due === undefined ? [] : [due]),
  ];
  return asViewer(pool, companyId, viewer, async (client) => {
    type Directory = Omit<ContactDirectory, "rows"> & {
      rows: DirectoryRow[];
    };
    const result = await client.query<{ directory: Directory }>(
      due === undefined
        ? "select weft.contact_directory_for($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as directory"
        : "select weft.contact_directory_due($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) as directory",
      values,
    );
    const directory = result.rows[0]?.directory;
    if (!directory) throw new Error("Missing contact directory");
    return { ...directory, rows: directory.rows.map(directoryRow) };
  });
}

/** The contacts `viewer` worked on last, among those that they may see today. */
export async function readRecentContacts(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  limit: number,
): Promise<ContactRow[]> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ rows: DirectoryRow[] }>(
      "select weft.contacts_recent($1) as rows",
      [limit],
    );
    return (result.rows[0]?.rows ?? []).map(directoryRow);
  });
}

/**
 * At most `rows` contacts `viewer` may see, sorted by the name they see (the
 * ones whose name they may not read last) and then by id, narrowed by
 * `filters`, after `filters.after` when given. The search loses its control
 * characters, which no name, address or number holds; a whole email address
 * is also looked for with its domain in ASCII (normalizeContactEmail()).
 */
async function contactRows(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  filters: ContactFilters,
  rows: number,
): Promise<ContactRow[]> {
  const values = [...contactQuery(filters), rows];
  const found = await asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{
      id: string;
      kind: ContactKind;
      name: string | null;
      source: ContactSource | null;
      site_id: string;
      site_name: string | null;
      assignee: string;
      assignee_name: string | null;
      email: string | null;
      phone: string | null;
      status_id: string | null;
      created_at: Date;
      hidden: string[];
    }>(
      `select id, kind, name, source, site_id, site_name, assignee, assignee_name, email, phone,
              status_id, created_at, hidden
         from weft.contacts_for($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      values,
    );
    return result.rows;
  });
  return found.map((row) => ({
    id: row.id,
    kind: row.kind,
    name: row.name,
    source: row.source,
    siteId: row.site_id,
    siteName: row.site_name,
    assigneeId: row.assignee,
    assigneeName: row.assignee_name,
    email: row.email,
    phone: row.phone,
    statusId: row.status_id,
    createdAt: row.created_at,
    hidden: row.hidden,
  }));
}

/** The contacts `viewer` may see, sorted by the name they see, narrowed by `filters`. */
export async function readContacts(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  filters: ContactFilters = {},
): Promise<ContactRow[]> {
  return contactRows(pool, companyId, viewer, filters, listSize(filters.limit));
}

/**
 * One page of the contacts `viewer` may see, as readContacts() lists them, and
 * the contact the next page goes on after (`after` of the filters), or null
 * when this page is the last one.
 */
export async function readContactPage(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  filters: ContactFilters = {},
): Promise<ContactPage> {
  const size = listSize(filters.limit);
  const rows = await contactRows(pool, companyId, viewer, filters, size + 1);
  if (rows.length <= size) return { rows, next: null };
  const page = rows.slice(0, size);
  return { rows: page, next: page[page.length - 1]?.id ?? null };
}

/**
 * Contact `contactId` as `viewer` may see it, with its channels and notes, or
 * null when they may not see it: a contact out of their reach and one that
 * does not exist read the same.
 */
export async function readContact(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
): Promise<ContactDetail | null> {
  if (typeof contactId !== "string" || !UUID.test(contactId)) return null;
  const id = contactId.toLowerCase();
  return asViewer(pool, companyId, viewer, async (client) => {
    const found = await client.query<{
      id: string;
      kind: ContactKind;
      name: string | null;
      source: ContactSource | null;
      address: string | null;
      site_id: string;
      site_name: string | null;
      assignee: string;
      assignee_name: string | null;
      created_by: string | null;
      created_by_name: string | null;
      created_at: Date;
      hidden: string[];
      can_note: boolean;
    }>(
      `select id, kind, name, source, address, site_id, site_name, assignee, assignee_name,
              created_by, created_by_name, created_at, hidden, can_note
         from weft.contact_for($1)`,
      [id],
    );
    const row = found.rows[0];
    if (row === undefined) return null;
    const channels = await client.query<ContactChannel>(
      "select id, kind, value from weft.contact_channels_for($1)",
      [id],
    );
    const notes = await client.query<{
      id: string;
      body: string;
      author: string | null;
      author_name: string | null;
      created_at: Date;
    }>("select id, body, author, author_name, created_at from weft.contact_notes_for($1)", [id]);
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      source: row.source,
      address: row.address,
      siteId: row.site_id,
      siteName: row.site_name,
      assigneeId: row.assignee,
      assigneeName: row.assignee_name,
      createdById: row.created_by,
      createdByName: row.created_by_name,
      createdAt: row.created_at,
      hidden: row.hidden,
      canNote: row.can_note,
      channels: channels.rows,
      notes: notes.rows.map((note) => ({
        id: note.id,
        body: note.body,
        authorId: note.author,
        authorName: note.author_name,
        createdAt: note.created_at,
      })),
    };
  });
}

/** Read only the visibility decision for a contact, without returning its values. */
export async function canReadContact(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
): Promise<boolean> {
  if (typeof contactId !== "string" || contactId.length !== 36 || !UUID.test(contactId))
    return false;
  return asViewer(pool, companyId, viewer, async (client) => {
    const result = await client.query<{ visible: boolean }>(
      "select exists (select from weft.contact_for($1)) as visible",
      [contactId],
    );
    return result.rows[0]?.visible === true;
  });
}

/** The session of this person is refused. Not a failure of the database. */
export const isRefusal = (error: unknown): boolean =>
  error instanceof ViewerMismatchError || (error as { code?: string } | null)?.code === "42501";

/**
 * The first question about a plugin on one contact, asked before anything about the plugin. A
 * refused session is a no too, so one answer covers every person without this contact.
 */
export async function hasContact(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
): Promise<boolean> {
  try {
    return await canReadContact(pool, companyId, viewer, contactId);
  } catch (error) {
    if (isRefusal(error)) return false;
    throw error;
  }
}

/** The sites where `viewer` may place a new contact; empty when they may create none. */
export async function readContactSites(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<Site[]> {
  return asViewer(pool, companyId, viewer, async (client) => {
    return (await client.query<Site>("select id, name from weft.contact_sites_for()")).rows;
  });
}

/** The fields of the contact that `input` writes: name, and each optional value given. */
function writtenFields(input: ContactInput): ContactField[] {
  const fields: ContactField[] = ["name"];
  if (input.source !== null) fields.push("source");
  if (input.address !== null) fields.push("address");
  if (input.email !== null) fields.push("email");
  if (input.phone !== null) fields.push("phone");
  return fields;
}

/**
 * `actor` creates `contact`, assigned to them; returns its id. Before the call
 * the database says what would stop it: a site where the actor may not place
 * a contact (ContactInputError "site") or fields no single bundle of theirs
 * creates together ("fields"). Nothing is recorded for those. A session the
 * database no longer takes as a full one of the actor is an ActionDeniedError
 * ("database"), as for any call. The id derives from a random seed
 * (contactIdFromSeed()): it names no contact that exists.
 */
export async function createContact(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contact: NewContact,
  onCreated?: (fact: string) => void,
): Promise<string> {
  const input = contactInput(contact);
  let problem: ContactProblem | null;
  try {
    problem = await asViewer(pool, companyId, actor, async (client) => {
      const found = await client.query<{ problem: ContactProblem | null }>(
        "select weft.contact_create_problem($1, $2) as problem",
        [input.siteId, writtenFields(input)],
      );
      return found.rows[0]?.problem ?? null;
    });
  } catch (error) {
    // A session that stopped being a full one of the actor since the caller
    // checked it (signed out, reset, deactivated) is refused here as the
    // registry refuses it (audit.ts, admit): a denial, not a failure.
    if ((error as { code?: unknown } | null)?.code === "42501") {
      throw new ActionDeniedError(CONTACT_CREATED_REF, "database");
    }
    throw error;
  }
  if (problem !== null) throw new ContactInputError(problem);
  const seed = randomUUID();
  const id = contactIdFromSeed(seed);
  const creation: ContactCreation = { ...input, seed };
  const fact = await performAction<string>(pool, {
    companyId,
    actor,
    via: "web",
    action: CONTACT_CREATED_REF,
    target: { kind: "contact", id },
    input: creation,
  });
  onCreated?.(fact);
  return id;
}

/** `actor` adds a note with `body` to contact `contactId`. */
export async function addContactNote(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  body: string,
  policy?: RecordPolicy,
): Promise<void> {
  const note: NoteInput = {
    body: noteBody(body),
    ...(policy === undefined ? {} : { policy: recordPolicy(policy, contactId) }),
  };
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: CONTACT_NOTE_ADDED_REF,
    target: { kind: "contact", id: requireUuid(contactId, "contact") },
    input: note,
  });
}

const whatsappTarget = (contactId: string) =>
  ({ kind: "contact", id: requireUuid(contactId, "contact") }) as const;

/**
 * Whether the card may open WhatsApp for this person: they read the phone number and may change the
 * contact in any way. False on a database that does not know the trace yet. A full disk refuses the
 * trace and not WhatsApp.
 */
export async function mayOpenWhatsapp(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
): Promise<boolean> {
  const target = whatsappTarget(contactId);
  const decision = await authorize({ companyId, actor }, CONTACT_WHATSAPP_OPENED_REF, target, pool);
  return decision.allowed || decision.reason === "disk" || decision.reason === "disk_stale";
}

/**
 * Leaves the trace that this person opened WhatsApp from the card. One trace for a person and a
 * contact every two minutes. It holds no number, and it does not say that anything was sent.
 */
export async function recordWhatsappOpened(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
): Promise<void> {
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: CONTACT_WHATSAPP_OPENED_REF,
    target: whatsappTarget(contactId),
  });
}
