// SPDX-License-Identifier: AGPL-3.0-only
// The status of a contact (slice S15): where a contact stands with the
// company, from a list of statuses each company keeps in order, with a type
// that never changes ("open", "customer" or "lost"), sub-statuses one level
// deep, and a colour from a fixed palette; and the history of each change.
//
// As for the contacts (contacts.ts), everything here runs on a pool of
// weft_business and reaches the data only through functions of the database
// that answer for the proven person (migration 0016):
// - the statuses are the vocabulary of the company: every person with a full
//   session reads them;
// - which status a contact has, and its history, is the field "status" of the
//   contact, read only when a bundle that reaches that contact names it;
// - a person changes it (core.contact.status_changed@1) when one bundle of
//   their roles updates that field on that contact, by the scope and site rules
//   of every change of a contact;
// - core.contact.became_customer@1 moves a contact to the first status of type
//   "customer", unless it has one already: the core action a plugin calls when
//   a deal is won (S34, D7). The type decides, never the label, so a status the
//   owner renamed still counts;
// - the owner adds statuses and sub-statuses, renames them, changes their
//   colour and moves them up or down (resource "contact_status").
import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";
import type { PersonActor } from "./actions.ts";
import { ActionDeniedError } from "./audit.ts";
import { asViewer } from "./contacts.ts";
import {
  CONTACT_BECAME_CUSTOMER_REF,
  CONTACT_STATUS_CHANGED_REF,
  CONTACT_STATUS_CREATED_REF,
  CONTACT_STATUS_EDITED_REF,
  CONTACT_STATUS_MOVED_REF,
  performAction,
} from "./core-actions.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Control characters: a label is one line of plain text, and loses them.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to remove them.
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

/** The types of a status, which never change (migration 0016). */
export const CONTACT_STATUS_TYPES = Object.freeze(["open", "customer", "lost"] as const);
export type ContactStatusType = (typeof CONTACT_STATUS_TYPES)[number];

/**
 * The colours a status may have, in their order: the status hues of DESIGN.md,
 * which the interface draws with --hue-<key>-bg and --hue-<key>-text.
 */
export const CONTACT_STATUS_COLOURS = Object.freeze([
  "gray",
  "blue",
  "indigo",
  "violet",
  "teal",
  "green",
  "amber",
  "red",
] as const);
export type ContactStatusColour = (typeof CONTACT_STATUS_COLOURS)[number];

/** The keys of the ready statuses every company starts with; the interface translates them. */
export const READY_CONTACT_STATUSES = Object.freeze([
  "new",
  "in_contact",
  "customer",
  "lost",
] as const);
export type ReadyContactStatus = (typeof READY_CONTACT_STATUSES)[number];

/** The longest label the database keeps, in characters (code points). */
export const CONTACT_STATUS_LIMITS = Object.freeze({ label: 60 });

/** The ways a status moves among its siblings. */
export const CONTACT_STATUS_DIRECTIONS = Object.freeze(["up", "down"] as const);
export type ContactStatusDirection = (typeof CONTACT_STATUS_DIRECTIONS)[number];

export function isContactStatusType(value: unknown): value is ContactStatusType {
  return typeof value === "string" && (CONTACT_STATUS_TYPES as readonly string[]).includes(value);
}

export function isContactStatusColour(value: unknown): value is ContactStatusColour {
  return typeof value === "string" && (CONTACT_STATUS_COLOURS as readonly string[]).includes(value);
}

/**
 * The keys of the palette before S24b, and the hue each one became: migration
 * 0030 moves the stored keys. Until 0030 is applied a status may still be
 * stored with grey or orange, which the S24 app may also still save; the
 * statuses are read with the key each one became, so every control and badge
 * of S24b shows its hue of today.
 */
export const LEGACY_STATUS_COLOURS: Readonly<Record<string, ContactStatusColour>> = Object.freeze({
  grey: "gray",
  orange: "amber",
});

/** The hue to draw a stored colour key with: the key itself, or what an old key became. */
export function statusHue(value: unknown): ContactStatusColour | null {
  if (isContactStatusColour(value)) return value;
  return typeof value === "string" ? (LEGACY_STATUS_COLOURS[value] ?? null) : null;
}

export function isContactStatusDirection(value: unknown): value is ContactStatusDirection {
  return (
    typeof value === "string" && (CONTACT_STATUS_DIRECTIONS as readonly string[]).includes(value)
  );
}

/** A status of the company. */
export interface ContactStatus {
  readonly id: string;
  /** The status it is a sub-status of; null for a status of the first level. */
  readonly parentId: string | null;
  readonly type: ContactStatusType;
  /** The key of a ready status, which the interface translates; null for one the company added. */
  readonly readyKey: ReadyContactStatus | null;
  /** The company's own name for it; null for a ready status that keeps its translated name. */
  readonly label: string | null;
  readonly colour: ContactStatusColour;
  /** Its place among its siblings, from 1. */
  readonly position: number;
}

/** One change of the status of a contact. */
export interface ContactStatusChange {
  readonly deadline?: Date;
  readonly imported?: boolean;
  readonly id: string;
  readonly fromStatusId: string;
  readonly toStatusId: string;
  /** Null when the change was imported and nobody recorded who made it. */
  readonly changedById: string | null;
  /** Null when nobody is recorded, or the viewer may not read the name. */
  readonly changedByName: string | null;
  readonly changedAt: Date;
  /** True when it came with a contact merged into this one. */
  readonly merged: boolean;
}

/** The status of a contact as the viewer may see it. */
export interface ContactStatusView {
  readonly statusId: string;
  /** Whether one bundle of the viewer changes it. A hint: the database decides. */
  readonly canSet: boolean;
  /** Newest first. */
  readonly history: readonly ContactStatusChange[];
}

/** A status the owner adds: of the first level with its type, or a sub-status of `parentId`. */
export interface NewContactStatus {
  readonly type?: ContactStatusType;
  readonly parentId?: string;
  readonly label: string;
  readonly colour: ContactStatusColour;
}

/** The input of core.contact.status_changed@1. */
export interface StatusChangeInput {
  readonly deadline?: string | null;
  readonly statusId: string;
}

export interface BulkStatusInput {
  readonly contacts: readonly string[];
  readonly status: string;
}

/** One atomic selection. Preserve input order for the registry's child attempts. */
export async function setContactStatuses(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactIds: readonly string[],
  statusId: string,
): Promise<void> {
  const contacts = contactIds.map((id) => requireUuid(id, "contact"));
  const first = contacts[0];
  if (!first || contacts.length > 100 || new Set(contacts).size !== contacts.length)
    throw new ContactStatusInputError("contact");
  const input: BulkStatusInput = { contacts, status: requireUuid(statusId, "status") };
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: "core.contact.status_changed_many@1",
    target: { kind: "contact", id: first },
    input,
  });
}

/** What core.contact.status_changed@1 answers. */
export interface StatusChangeOutput {
  /** False when the contact had that status already: nothing was recorded. */
  readonly changed: boolean;
}

/** What core.contact.became_customer@1 answers. */
export interface BecameCustomerOutput {
  /** The status the contact moved to; null when its status was of type "customer" already. */
  readonly statusId: string | null;
}

/** The input of core.contact_status.created@1, with the seed its id derives from. */
export interface StatusCreation {
  readonly seed: string;
  readonly type: ContactStatusType | null;
  readonly parentId: string | null;
  readonly label: string;
  readonly colour: ContactStatusColour;
}

/** The input of core.contact_status.changed@1: null gives a ready status its translated name back. */
export interface StatusEditInput {
  readonly label: string | null;
  readonly colour: ContactStatusColour;
}

/** The input of core.contact_status.moved@1. */
export interface StatusMoveInput {
  readonly direction: ContactStatusDirection;
}

/** What core.contact_status.moved@1 answers. */
export interface StatusMoveOutput {
  /** False for the first status moved up or the last one moved down. */
  readonly moved: boolean;
}

/** Which part of a change of status is not acceptable. */
export type ContactStatusProblem =
  "status" | "contact" | "type" | "parent" | "label" | "colour" | "direction";

/** A value the database would refuse, found before the call. */
export class ContactStatusInputError extends TypeError {
  readonly problem: ContactStatusProblem;
  constructor(problem: ContactStatusProblem) {
    super(`the ${problem} of the contact status is not acceptable`);
    this.name = "ContactStatusInputError";
    this.problem = problem;
  }
}

function requireUuid(value: unknown, problem: ContactStatusProblem): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new ContactStatusInputError(problem);
  return value.toLowerCase();
}

/**
 * The label of a status as the database keeps it, whichever way it is
 * written (weft.contact_status_label() of migration 0016 makes the same of a
 * label a call sends): each control character a space, trimmed, with its inner
 * runs of white space as one space; "" when nothing is left. A ContactStatusInputError ("label") when it is longer
 * than CONTACT_STATUS_LIMITS.label characters, counted as the database counts
 * them (code points, so an emoji is one).
 */
export function statusLabel(value: unknown): string {
  if (typeof value !== "string") return "";
  const label = value.replace(CONTROLS, " ").trim().replace(/\s+/g, " ");
  if (Array.from(label).length > CONTACT_STATUS_LIMITS.label) {
    throw new ContactStatusInputError("label");
  }
  return label;
}

/**
 * The id of the contact status created from `seed`, as
 * weft.contact_status_id_from_seed() (migration 0016) derives it: the first 16
 * bytes of the SHA-256 of "weft.contact_status:" and the seed in lowercase, as
 * a version 8 id (RFC 9562).
 */
export function contactStatusIdFromSeed(seed: string): string {
  if (typeof seed !== "string" || !UUID.test(seed)) throw new TypeError("a seed is a uuid");
  const digest = createHash("sha256")
    .update(`weft.contact_status:${seed.toLowerCase()}`, "utf8")
    .digest()
    .subarray(0, 16);
  digest[6] = ((digest[6] as number) & 0x0f) | 0x80;
  digest[8] = ((digest[8] as number) & 0x3f) | 0x80;
  const hex = digest.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Runs `work` as `viewer` (asViewer of contacts.ts) before a call of
 * `action`: a session the database no longer takes as a full one of the
 * viewer (signed out, reset, deactivated since the caller checked it) is an
 * ActionDeniedError ("database"), as the registry answers it, never a raw
 * error of the database.
 */
async function beforeCall<T>(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  action: string,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  try {
    return await asViewer(pool, companyId, viewer, work);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "42501") {
      throw new ActionDeniedError(action, "database");
    }
    throw error;
  }
}

async function statusRows(client: pg.PoolClient): Promise<ContactStatus[]> {
  const found = await client.query<{
    id: string;
    parent_id: string | null;
    type: ContactStatusType;
    ready_key: ReadyContactStatus | null;
    label: string | null;
    colour: string;
    status_position: number;
  }>(
    `select id, parent_id, type, ready_key, label, colour, status_position
       from weft.contact_statuses_for()`,
  );
  return found.rows.map((row) => ({
    id: row.id,
    parentId: row.parent_id,
    type: row.type,
    readyKey: row.ready_key,
    label: row.label,
    // The palette's foreign key leaves a key of today or one of before S24b.
    colour: statusHue(row.colour) ?? "gray",
    position: row.status_position,
  }));
}

/**
 * The statuses of the company, for `viewer`: those of the first level in
 * order, each followed by its sub-statuses in order.
 */
export async function readContactStatuses(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<ContactStatus[]> {
  return asViewer(pool, companyId, viewer, statusRows);
}

/** Whether `viewer` may manage the statuses (the owner). A hint for the page: each change is checked again. */
export async function managesContactStatuses(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<boolean> {
  return asViewer(pool, companyId, viewer, async (client) => {
    const found = await client.query<{ manages: boolean }>(
      "select weft.manages_contact_statuses() as manages",
    );
    return found.rows[0]?.manages === true;
  });
}

/**
 * The status of contact `contactId` and its history, as `viewer` may see
 * them, or null when they may not read its field "status" (a contact they do
 * not see, or that does not exist, reads the same).
 */
export async function readContactStatus(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  contactId: string,
): Promise<ContactStatusView | null> {
  if (typeof contactId !== "string" || !UUID.test(contactId)) return null;
  const id = contactId.toLowerCase();
  return asViewer(pool, companyId, viewer, async (client) => {
    const deadlines = (
      await client.query(
        "select pg_catalog.to_regprocedure('weft.status_deadlines(uuid)') is not null as available",
      )
    ).rows[0].available;
    // One statement, so the status and its history are of one same moment:
    // both reads are stable, and see the snapshot of the statement.
    const found = await client.query<{
      status_id: string;
      can_set: boolean;
      change_id: string | null;
      from_status: string;
      to_status: string;
      changed_by: string | null;
      changed_by_name: string | null;
      deadline: Date | null;
      imported: boolean;
      changed_at: Date;
      merged: boolean;
    }>(
      `select s.status_id, s.can_set, h.id as change_id, h.from_status, h.to_status,
              h.changed_by, h.changed_by_name, h.changed_at, ${deadlines ? "d.deadline,d.imported," : ""} coalesce(o.merged, false) as merged
         from weft.contact_status_for($1) s
         left join lateral weft.contact_status_changes_for($1) with ordinality
           as h (id, from_status, to_status, changed_by, changed_by_name, changed_at, n) on true
         ${deadlines ? "left join weft.status_deadlines($1) d on d.id=h.id" : ""}
         left join weft.contact_status_origins_for($1) o on o.id = h.id
        order by h.changed_at desc,h.n`,
      [id],
    );
    const first = found.rows[0];
    if (first === undefined) return null;
    return {
      statusId: first.status_id,
      canSet: first.can_set,
      history: found.rows
        .filter((change) => change.change_id !== null)
        .map((change) => ({
          id: change.change_id as string,
          fromStatusId: change.from_status,
          toStatusId: change.to_status,
          changedById: change.changed_by,
          changedByName: change.changed_by_name,
          changedAt: change.changed_at,
          ...(change.deadline ? { deadline: change.deadline } : {}),
          ...(change.imported ? { imported: true } : {}),
          merged: change.merged,
        })),
    };
  });
}

/**
 * `actor` sets the status of contact `contactId` to `statusId`. Answers
 * whether it changed: a contact at that status already keeps it, and no change
 * is recorded. A status that is not one of the company's is a
 * ContactStatusInputError ("status"), before the call; whether the actor may
 * change the status of that contact is decided by the database only, so a
 * contact out of their reach and one that does not exist are refused alike
 * (ActionDeniedError).
 */
export async function setContactStatus(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
  statusId: string,
  deadline?: string,
): Promise<boolean> {
  const contact = requireUuid(contactId, "contact");
  const status = requireUuid(statusId, "status");
  const statuses = await beforeCall(pool, companyId, actor, CONTACT_STATUS_CHANGED_REF, statusRows);
  if (!statuses.some((known) => known.id === status)) throw new ContactStatusInputError("status");
  if (deadline && !Number.isFinite(Date.parse(deadline)))
    throw new ContactStatusInputError("status");
  const input: StatusChangeInput = {
    statusId: status,
    ...(deadline ? { deadline: new Date(deadline).toISOString() } : {}),
  };
  const output = await performAction<StatusChangeOutput>(pool, {
    companyId,
    actor,
    via: "web",
    action: CONTACT_STATUS_CHANGED_REF,
    target: { kind: "contact", id: contact },
    input,
  });
  return output.changed;
}

/**
 * `actor` moves contact `contactId` to the first status of type "customer",
 * unless its status is of that type already. Answers the status it moved to,
 * or null when nothing changed. The core action a plugin calls when a deal is
 * won (S34, D7): the type decides, never the label.
 */
export async function markContactCustomer(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  contactId: string,
): Promise<string | null> {
  const output = await performAction<BecameCustomerOutput>(pool, {
    companyId,
    actor,
    via: "web",
    action: CONTACT_BECAME_CUSTOMER_REF,
    target: { kind: "contact", id: requireUuid(contactId, "contact") },
    input: {},
  });
  return output.statusId;
}

/**
 * The input of core.contact_status.created@1 for `status`, with a new seed;
 * or a ContactStatusInputError. A sub-status takes the type of its parent,
 * which must be a status of the first level of the company (`statuses`).
 */
export function statusCreation(
  status: NewContactStatus,
  statuses: readonly ContactStatus[],
): StatusCreation {
  const label = statusLabel(status.label);
  if (label === "") throw new ContactStatusInputError("label");
  if (!isContactStatusColour(status.colour)) throw new ContactStatusInputError("colour");
  if (status.parentId !== undefined && status.parentId !== null && status.parentId !== "") {
    const parentId = requireUuid(status.parentId, "parent");
    const parent = statuses.find((known) => known.id === parentId);
    if (parent === undefined || parent.parentId !== null) {
      throw new ContactStatusInputError("parent");
    }
    if (status.type !== undefined && status.type !== parent.type) {
      throw new ContactStatusInputError("type");
    }
    return { seed: randomUUID(), type: null, parentId, label, colour: status.colour };
  }
  if (!isContactStatusType(status.type)) throw new ContactStatusInputError("type");
  return { seed: randomUUID(), type: status.type, parentId: null, label, colour: status.colour };
}

/** `actor` adds `status`, the last among its siblings; returns its id. */
export async function createContactStatus(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  status: NewContactStatus,
): Promise<string> {
  const statuses = await beforeCall(pool, companyId, actor, CONTACT_STATUS_CREATED_REF, statusRows);
  const creation = statusCreation(status, statuses);
  const id = contactStatusIdFromSeed(creation.seed);
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: CONTACT_STATUS_CREATED_REF,
    target: { kind: "contact_status", id },
    input: creation,
  });
  return id;
}

/**
 * `actor` gives status `statusId` label `label` and colour `colour`; its type
 * does not change. An empty label gives a ready status its translated name
 * back; a status the company added always keeps a label of its own
 * (ContactStatusInputError "label").
 */
export async function editContactStatus(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  statusId: string,
  change: { readonly label: string; readonly colour: ContactStatusColour },
): Promise<void> {
  const id = requireUuid(statusId, "status");
  const label = statusLabel(change.label);
  if (!isContactStatusColour(change.colour)) throw new ContactStatusInputError("colour");
  const statuses = await beforeCall(pool, companyId, actor, CONTACT_STATUS_EDITED_REF, statusRows);
  const status = statuses.find((known) => known.id === id);
  if (status === undefined) throw new ContactStatusInputError("status");
  if (label === "" && status.readyKey === null) throw new ContactStatusInputError("label");
  const input: StatusEditInput = { label: label === "" ? null : label, colour: change.colour };
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: CONTACT_STATUS_EDITED_REF,
    target: { kind: "contact_status", id },
    input,
  });
}

/** `actor` moves status `statusId` one place up or down among its siblings; answers whether it moved. */
export async function moveContactStatus(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  statusId: string,
  direction: ContactStatusDirection,
): Promise<boolean> {
  const id = requireUuid(statusId, "status");
  if (!isContactStatusDirection(direction)) throw new ContactStatusInputError("direction");
  const input: StatusMoveInput = { direction };
  const output = await performAction<StatusMoveOutput>(pool, {
    companyId,
    actor,
    via: "web",
    action: CONTACT_STATUS_MOVED_REF,
    target: { kind: "contact_status", id },
    input,
  });
  return output.moved;
}
