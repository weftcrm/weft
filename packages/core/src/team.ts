// SPDX-License-Identifier: AGPL-3.0-only
// The team of a company (slice S10): its sites, its roles, and its people with
// the roles and sites each one has.
//
// Everything here runs on a pool of weft_business (createPool with
// BUSINESS_ROLE), which holds no privilege on any table: it reaches the team
// only through functions of the database that answer for a person.
//
// Every read proves the session of the person who reads (the viewer) in its
// transaction, and the database answers with what that person's bundles cover
// and nothing else: a person no bundle reaches is not listed, and a field no
// matching bundle names comes back empty, with its name in `hidden` (migration
// 0011, weft.team_members()). The viewer is the person of the session, never a
// parameter. Nothing here filters or hides on its own.
//
// Every change is an action the person runs in their own name, through the
// action registry: the database admits it only for the person of the session,
// when one single bundle of their roles covers it on its target, admits it
// again under the lock of the team, and the call leaves its fact.
import { randomUUID } from "node:crypto";
import type pg from "pg";
import type { GrantOperation, GrantScope, PersonActor } from "./actions.ts";
import { ActionDeniedError, ActionFailedError } from "./audit.ts";
import { withCompany } from "./context.ts";
import {
  authorize,
  PERSON_CREATED_REF,
  PERSON_DEACTIVATED_REF,
  PERSON_REACTIVATED_REF,
  PERSON_ROLES_SET_REF,
  PERSON_SECOND_FACTOR_RESET_REF,
  PERSON_SITES_SET_REF,
  performAction,
  ROLE_SECOND_FACTOR_SET_REF,
  SITE_CREATED_REF,
} from "./core-actions.ts";
import { proveCredential } from "./credentials.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One bundle of a person's roles. */
export interface Bundle {
  readonly resource: string;
  readonly operation: GrantOperation;
  readonly fields: readonly string[];
  readonly scope: GrantScope;
}

/** A person of the team, as the viewer may see them. */
export interface TeamMember {
  readonly id: string;
  /** Empty (null) when no bundle that reaches this person names the field. */
  readonly name: string | null;
  readonly email: string | null;
  readonly roleIds: readonly string[] | null;
  readonly siteIds: readonly string[] | null;
  /** The fields withheld from this row. */
  readonly hidden: readonly string[];
}

export interface Site {
  readonly id: string;
  readonly name: string;
}

/** A role: a ready one, named by its key, or one of the company's own, named by the owner. */
export interface Role {
  readonly id: string;
  readonly readyKey: string | null;
  readonly name: string | null;
}

/** The ready roles, the same for every company (migration 0011). */
export const READY_ROLES = Object.freeze([
  "owner",
  "site_manager",
  "sales",
  "warehouse",
  "read_only",
] as const);

export function requireUuid(value: string, what: string): string {
  if (typeof value !== "string" || !UUID.test(value)) throw new TypeError(`${what} must be a uuid`);
  return value.toLowerCase();
}

/**
 * Runs `query` in a transaction that first proves `viewer`'s session; a
 * session that is not a full one of that person is refused (42501). Also the
 * owner's lockout settings (lockout.ts) read through it.
 */
export async function readAs<Row extends pg.QueryResultRow>(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
  query: string,
): Promise<Row[]> {
  return withCompany(pool, companyId, async (client) => {
    const proved = await proveCredential(client, viewer.credential);
    if (proved !== String(viewer.id).toLowerCase()) {
      throw new Error("the session is not the viewer's");
    }
    return (await client.query<Row>(query)).rows;
  });
}

/** The bundles of `viewer`'s roles. Only to choose what to offer: every action is checked again. */
export async function readBundles(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<Bundle[]> {
  return readAs<Bundle>(
    pool,
    companyId,
    viewer,
    "select resource, operation, fields, scope from weft.my_bundles()",
  );
}

/**
 * Whether one bundle grants `operation` on `resource` for all of `fields`, in
 * some scope. A hint for the interface, never a permission: the database
 * decides on every call.
 */
export function bundlesOffer(
  bundles: readonly Bundle[],
  resource: string,
  operation: GrantOperation,
  fields: readonly string[],
): boolean {
  return bundles.some(
    (bundle) =>
      bundle.resource === resource &&
      bundle.operation === operation &&
      fields.every((field) => bundle.fields.includes(field)),
  );
}

/** The people of the company as `viewer` may see them; empty for a viewer without a bundle. */
export async function readTeam(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<TeamMember[]> {
  const rows = await readAs<{
    id: string;
    name: string | null;
    email: string | null;
    role_ids: string[] | null;
    site_ids: string[] | null;
    hidden: string[];
  }>(
    pool,
    companyId,
    viewer,
    "select id, name, email, role_ids, site_ids, hidden from weft.team_members()",
  );
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    email: row.email,
    roleIds: row.role_ids,
    siteIds: row.site_ids,
    hidden: row.hidden,
  }));
}

/** The sites whose name `viewer` may read. */
export async function readSites(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<Site[]> {
  return readAs<Site>(pool, companyId, viewer, "select id, name from weft.sites_for()");
}

/** The roles whose name `viewer` may read, the ready ones first, in their order. */
export async function readRoles(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<Role[]> {
  const rows = await readAs<{ id: string; ready_key: string | null; name: string | null }>(
    pool,
    companyId,
    viewer,
    "select id, ready_key, name from weft.roles_for()",
  );
  return rows.map((row) => ({ id: row.id, readyKey: row.ready_key, name: row.name }));
}

/** `actor` creates a site named `name`; returns its id. */
export async function createSite(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  name: string,
): Promise<string> {
  const trimmed = typeof name === "string" ? name.trim() : "";
  if (trimmed === "") throw new TypeError("a site needs a name");
  const id = randomUUID();
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: SITE_CREATED_REF,
    target: { kind: "site", id },
    input: { name: trimmed },
  });
  return id;
}

/** What creating a person needs. The password is hashed by `hashPassword`, only once allowed. */
export interface NewPerson {
  readonly name: string;
  /** Trimmed and in lowercase, as sign-in looks it up. */
  readonly email: string;
}

/** The address is used by another person already. */
export class EmailTakenError extends Error {
  constructor() {
    super("another person signs in with this address");
    this.name = "EmailTakenError";
  }
}

/** Whether `error` is the failure of a call whose new person's address is in use. */
function addressTaken(error: unknown): boolean {
  if (!(error instanceof ActionFailedError) || error.recorded !== "failed") return false;
  const cause = error.cause as { code?: unknown; constraint?: unknown } | undefined;
  return cause?.code === "23505" && cause.constraint === "users_email_key";
}

/**
 * `actor` creates a person who can sign in with `email` and the password
 * `hashPassword` hashes; returns the person's id. The person has no role and no
 * site, so sees nothing, until someone sets them.
 *
 * The database admits the call first, with `actor`'s session: someone who may
 * not create people is denied before the password is hashed (slow on purpose)
 * and before anything looks at the address, so the answer is the same whether
 * the address is in use or not. Only the admitted call writes the person, and
 * an address in use fails it there, under its unique key (EmailTakenError):
 * the call ends failed and keeps nothing.
 */
export async function createPerson(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  person: NewPerson,
  hashPassword: () => Promise<string>,
): Promise<string> {
  const name = typeof person.name === "string" ? person.name.trim() : "";
  const email = typeof person.email === "string" ? person.email.trim().toLowerCase() : "";
  if (name === "" || email === "") throw new TypeError("a person needs a name and an address");
  const id = randomUUID();
  const target = { kind: "user", id } as const;
  const decision = await authorize({ companyId, actor }, PERSON_CREATED_REF, target, pool);
  if (!decision.allowed) throw new ActionDeniedError(PERSON_CREATED_REF, decision.reason);
  const passwordHash = await hashPassword();
  try {
    await performAction(pool, {
      companyId,
      actor,
      via: "web",
      action: PERSON_CREATED_REF,
      target,
      input: { name, email, passwordHash },
    });
  } catch (error) {
    if (addressTaken(error)) throw new EmailTakenError();
    throw error;
  }
  return id;
}

function idSet(ids: readonly string[], what: string): string[] {
  return [...new Set(Array.from(ids, (id) => requireUuid(id, what)))].sort();
}

/** `actor` sets the roles of `personId` to exactly `roleIds`. */
export async function setPersonRoles(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  personId: string,
  roleIds: readonly string[],
): Promise<void> {
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: PERSON_ROLES_SET_REF,
    target: { kind: "user", id: requireUuid(personId, "the person") },
    input: { ids: idSet(roleIds, "a role") },
  });
}

/** `actor` sets the sites of `personId` to exactly `siteIds`. */
export async function setPersonSites(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  personId: string,
  siteIds: readonly string[],
): Promise<void> {
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: PERSON_SITES_SET_REF,
    target: { kind: "user", id: requireUuid(personId, "the person") },
    input: { ids: idSet(siteIds, "a site") },
  });
}

/**
 * Whether a person is active and has a second factor (S11), as the viewer may
 * see them. A value is null when no bundle that reaches the person names its
 * field ("active", or "second_factor" for the other two).
 */
export interface PersonAccess {
  readonly id: string;
  readonly active: boolean | null;
  /** The person enrolled the code of an authenticator app. */
  readonly secondFactor: boolean | null;
  /** A role of the person requires the second factor. */
  readonly required: boolean | null;
}

/** Whether each person `viewer` may see that of is active and has a second factor. */
export async function readTeamAccess(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<PersonAccess[]> {
  const rows = await readAs<{
    id: string;
    active: boolean | null;
    second_factor: boolean | null;
    required: boolean | null;
  }>(pool, companyId, viewer, "select id, active, second_factor, required from weft.team_access()");
  return rows.map((row) => ({
    id: row.id,
    active: row.active,
    secondFactor: row.second_factor,
    required: row.required,
  }));
}

/** Whether a role requires the second factor. */
export interface RoleRequirement {
  readonly id: string;
  readonly required: boolean;
}

/** The requirement of each role whose "second_factor" `viewer` may read. */
export async function readRoleRequirements(
  pool: pg.Pool,
  companyId: string,
  viewer: PersonActor,
): Promise<RoleRequirement[]> {
  return readAs<RoleRequirement>(
    pool,
    companyId,
    viewer,
    "select id, required from weft.role_second_factor()",
  );
}

/**
 * `actor` removes the second factor of `personId` (the secret and the recovery
 * codes) and closes every session of that person, who enrols again at the next
 * sign-in when a role of theirs requires it.
 */
export async function resetSecondFactor(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  personId: string,
): Promise<void> {
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: PERSON_SECOND_FACTOR_RESET_REF,
    target: { kind: "user", id: requireUuid(personId, "the person") },
    input: {},
  });
}

/** `actor` deactivates `personId`: every session closes at once, and none opens. */
export async function deactivatePerson(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  personId: string,
): Promise<void> {
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: PERSON_DEACTIVATED_REF,
    target: { kind: "user", id: requireUuid(personId, "the person") },
    input: {},
  });
}

/** `actor` reactivates `personId`, who signs in again with their password. */
export async function reactivatePerson(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  personId: string,
): Promise<void> {
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: PERSON_REACTIVATED_REF,
    target: { kind: "user", id: requireUuid(personId, "the person") },
    input: {},
  });
}

/** `actor` sets whether role `roleId` requires the second factor. */
export async function setRoleSecondFactor(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  roleId: string,
  required: boolean,
): Promise<void> {
  if (typeof required !== "boolean") throw new TypeError("the requirement is on or off");
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: ROLE_SECOND_FACTOR_SET_REF,
    target: { kind: "role", id: requireUuid(roleId, "the role") },
    input: { required },
  });
}

export interface CustomRole {
  readonly name: string;
  readonly required: boolean;
  readonly bundles: readonly Bundle[];
}

export function readRoleTemplates(pool: pg.Pool, companyId: string, viewer: PersonActor) {
  return readAs<Omit<Bundle, "scope">>(
    pool,
    companyId,
    viewer,
    "select resource,operation,fields from weft.team_templates()",
  );
}

export async function createCustomRole(
  pool: pg.Pool,
  companyId: string,
  actor: PersonActor,
  role: CustomRole,
): Promise<string> {
  if (!role.bundles.length || role.bundles.some((b) => !b.fields.length))
    throw new Error("Select at least one permission per bundle.");
  const id = randomUUID();
  await performAction(pool, {
    companyId,
    actor,
    via: "web",
    action: "core.role.created@1",
    target: { kind: "role", id },
    input: role,
  });
  return id;
}
