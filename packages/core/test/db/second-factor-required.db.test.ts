// SPDX-License-Identifier: AGPL-3.0-only

// Required second factor and deactivation against a real database (slice S11).
//
// Whether a session is a full one is decided by the database, from the session,
// the person and their roles at the moment of the request: these tests ask it
// the way the app does (sessionStanding(), as the runtime role) and the way
// every business read and change does (weft.prove_session(), as the business
// role). The owner's changes go through the action registry and leave facts.
// Sessions are opened by the admin (openFullSession, openPasswordSession), since
// the sign-in form is not under test here. Only fictional people of "Bottega
// Esempio" appear.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../../src/admin.ts";
import {
  ActionDeniedError,
  ActionFailedError,
  BUSINESS_ROLE,
  changePassword,
  completePasswordReset,
  createOwner,
  createPerson,
  credentialVersionOf,
  deactivatePerson,
  hashResetToken,
  isCompanyOwner,
  isResetLinkUsable,
  issueInstallCode,
  JOBS_ROLE,
  lockedAccounts,
  lockoutSettingsFor,
  MIGRATOR_ROLE,
  normalizeRecoveryCode,
  PERSON_DEACTIVATED_REF,
  PERSON_REACTIVATED_REF,
  PERSON_SECOND_FACTOR_RESET_REF,
  passwordResetJobs,
  ROLE_SECOND_FACTOR_SET_REF,
  RUNTIME_ROLE,
  reactivatePerson,
  readRoleRequirements,
  readRoles,
  readTeam,
  readTeamAccess,
  recordSignInFailure,
  requestPasswordReset,
  resetLinkKey,
  resetSecondFactor,
  resetToken,
  runOnce,
  type Standing,
  sessionStanding,
  setPersonRoles,
  setRoleSecondFactor,
  totpCode,
  totpStep,
  twoFactorKeys,
  unlockAccount,
  useRecoveryCode,
  verifyTotpCode,
  withCompany,
} from "../../src/index.ts";
import { loadShippedMigrations } from "../../src/migration-files.ts";
import type { WebActor } from "../../src/testing.ts";
import {
  createTestDatabase,
  openFullSession,
  openPasswordSession,
  type TestDatabase,
} from "../../src/testing.ts";
import { hashRecoveryCode, sealTotpSecret } from "../../src/two-factor.ts";

let database: TestDatabase;
let runtime: pg.Pool;
let business: pg.Pool;
let jobs: pg.Pool;
let migrator: pg.Pool;
let admin: pg.Client;

const COMPANY = randomUUID();
let marco: WebActor;
const roles: Record<string, string> = {};

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

const fixtureHash = async () => "hash-of-a-fixture-password";

/** The people of the fixtures besides Marco, the owner (docs/piano-cuore.md). */
type FixturePerson = "Giulia" | "Luca" | "Anna" | "Paolo Bianchi";
const emails = new Map<string, string>();

/**
 * A new person created by Marco, with `roleKeys`; not enrolled, no session. The
 * same fixture person appears in several tests, so each one gets an address of
 * its own, with a generated suffix.
 */
async function newPerson(name: FixturePerson, roleKeys: string[]): Promise<string> {
  const slug = name.toLowerCase().replace(/\s+/g, ".");
  const email = `${slug}.${randomBytes(4).toString("hex")}@bottega-esempio.example`;
  const id = await createPerson(business, COMPANY, marco, { name, email }, fixtureHash);
  emails.set(id, email);
  await setPersonRoles(
    business,
    COMPANY,
    marco,
    id,
    roleKeys.map((key) => roles[key] as string),
  );
  return id;
}

/** The address `newPerson` gave person `id`. */
function emailOf(id: string): string {
  return emails.get(id) as string;
}

/** `id` with a session a password opened: full or restricted, as the database says. */
async function withPassword(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openPasswordSession(database, id) },
  };
}

/** `id`, enrolled, with a session that passed the second factor. */
async function withSecondFactor(id: string): Promise<WebActor> {
  return {
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(database, id) },
  };
}

/** What `who`'s session is now, as the app asks it on every request. */
function standing(who: WebActor): Promise<Standing | null> {
  return sessionStanding(runtime, COMPANY, who.credential.session);
}

/** Whether the business role can prove `who`'s session now. */
async function proves(who: WebActor): Promise<boolean> {
  try {
    await withCompany(business, COMPANY, (client) =>
      client.query("select weft.prove_session($1)", [who.credential.session]),
    );
    return true;
  } catch (error) {
    if (errorCode(error) === "42501") return false;
    throw error;
  }
}

/** One row of the sign-in tables of person `id`, read by the admin. */
async function signInState(id: string) {
  const result = await admin.query<{
    enrolled: boolean;
    secrets: number;
    codes: number;
    sessions: number;
    active: boolean;
  }>(
    `select u.two_factor_enabled as enrolled,
            (select count(*)::integer from weft_auth.two_factors f where f.user_id = u.id) as secrets,
            (select count(*)::integer from weft_auth.recovery_codes c where c.user_id = u.id) as codes,
            (select count(*)::integer from weft_auth.sessions s where s.user_id = u.id) as sessions,
            u.deactivated_at is null as active
       from weft_auth.users u where u.id = $1`,
    [id],
  );
  return result.rows[0];
}

interface Fact {
  outcome: string;
  actor_name: string;
  body: unknown;
}

/** The facts of `action` on `target`, read by the admin. */
async function factsOf(action: string, target: string): Promise<Fact[]> {
  const result = await admin.query<Fact>(
    `select f.outcome, f.actor_name, c.body
       from weft.audit_facts f left join weft.audit_content c on c.fact_id = f.id
      where f.action_id || '@' || f.action_version = $1 and f.target_id = $2
      order by f.occurred_at`,
    [action, target],
  );
  return result.rows;
}

/** Ten fixture recovery codes for `id`, as enrolment would keep their hashes. */
async function keepRecoveryCodes(id: string): Promise<void> {
  for (let n = 0; n < 10; n++) {
    await admin.query("insert into weft_auth.recovery_codes (user_id, code_hash) values ($1, $2)", [
      id,
      randomBytes(32),
    ]);
  }
}

/** A role of the company's own, with these bundles: a fixture, no slice action makes one yet. */
async function ownRole(
  name: string,
  bundles: { resource: string; operation: string; fields: string[]; scope: string }[],
): Promise<string> {
  return withCompany(migrator, COMPANY, async (client) => {
    const role = await client.query<{ id: string }>(
      "insert into weft.roles (company_id, name) values ($1, $2) returning id",
      [COMPANY, name],
    );
    const id = role.rows[0]?.id as string;
    for (const bundle of bundles) {
      await client.query(
        `insert into weft.role_grants (company_id, role_id, resource, operation, fields, scope)
         values ($1, $2, $3, $4, $5, $6)`,
        [COMPANY, id, bundle.resource, bundle.operation, bundle.fields, bundle.scope],
      );
    }
    return id;
  });
}

beforeAll(async () => {
  database = await createTestDatabase();
  runtime = new pg.Pool({ connectionString: database.urlFor(RUNTIME_ROLE), max: 4 });
  business = new pg.Pool({ connectionString: database.urlFor(BUSINESS_ROLE), max: 4 });
  jobs = new pg.Pool({ connectionString: database.urlFor(JOBS_ROLE), max: 1 });
  migrator = new pg.Pool({ connectionString: database.urlFor(MIGRATOR_ROLE), max: 2 });
  admin = await database.connect("admin");

  await withCompany(runtime, COMPANY, (client) =>
    client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [COMPANY]),
  );
  const code = await issueInstallCode(runtime, COMPANY);
  marco = await withSecondFactor(
    await createOwner(
      runtime,
      COMPANY,
      { code, name: "Marco", email: "marco@bottega-esempio.example" },
      fixtureHash,
    ),
  );
  for (const role of await readRoles(business, COMPANY, marco)) {
    if (role.readyKey !== null) roles[role.readyKey] = role.id;
  }
});

afterAll(async () => {
  await Promise.all([runtime?.end(), business?.end(), jobs?.end(), migrator?.end()]);
  await database?.drop();
});

describe("the second factor a role requires", () => {
  it("is required by the ready roles owner and site manager, and by no other", async () => {
    const result = await admin.query<{ ready_key: string; second_factor_required: boolean }>(
      `select r.ready_key, r.second_factor_required from weft.roles r
        where r.company_id = $1 and r.ready_key is not null order by r.ready_key`,
      [COMPANY],
    );
    expect(result.rows).toEqual([
      { ready_key: "owner", second_factor_required: true },
      { ready_key: "read_only", second_factor_required: false },
      { ready_key: "sales", second_factor_required: false },
      { ready_key: "site_manager", second_factor_required: true },
      { ready_key: "warehouse", second_factor_required: false },
    ]);
    const requirements = await readRoleRequirements(business, COMPANY, marco);
    expect(
      requirements
        .filter((role) => role.required)
        .map((role) => role.id)
        .sort(),
    ).toEqual([roles.owner, roles.site_manager].sort());
  });

  it("lets a password alone open a full session when no role requires it, on the server and in the database", async () => {
    const giulia = await withPassword(await newPerson("Giulia", ["sales"]));
    expect(await standing(giulia)).toBe("full");
    expect(await proves(giulia)).toBe(true);
    expect((await readTeam(business, COMPANY, giulia)).length).toBeGreaterThan(0);
  });

  it("keeps a person whose role requires it and who has none to the second factor: their session proves nobody", async () => {
    const luca = await withPassword(await newPerson("Luca", ["site_manager"]));
    expect(await standing(luca)).toBe("restricted");
    expect(await proves(luca)).toBe(false);
    const read = await readTeam(business, COMPANY, luca).catch((error: unknown) => error);
    expect(errorCode(read)).toBe("42501");
    // Nor can they change anything: the call is denied before it runs.
    const call = await setPersonRoles(business, COMPANY, luca, luca.id, []).catch(
      (error: unknown) => error,
    );
    expect(call).toBeInstanceOf(ActionDeniedError);
    // Enrolled, with a session that passed it: full.
    const enrolled = await withSecondFactor(luca.id);
    expect(await standing(enrolled)).toBe("full");
    expect(await proves(enrolled)).toBe(true);
  });

  it("keeps an enrolled person to the second factor whatever their roles", async () => {
    const id = await newPerson("Anna", ["sales"]);
    await withSecondFactor(id);
    const password = await withPassword(id);
    expect(await standing(password)).toBe("restricted");
    expect(await proves(password)).toBe(false);
  });

  it("never lets a sign-in provider stand for the second factor (decision of 2026-12-07)", async () => {
    const id = await newPerson("Paolo Bianchi", ["sales"]);
    const provider: WebActor = {
      kind: "user",
      id,
      credential: {
        kind: "web" as const,
        session: await openPasswordSession(database, id, "provider"),
      },
    };
    expect(await standing(provider)).toBe("restricted");
    expect(await proves(provider)).toBe(false);
    // How a session was opened never changes afterwards.
    const changed = await runtime
      .query("update weft_auth.sessions set first_factor = 'password' where token = $1", [
        provider.credential.session,
      ])
      .catch((error: unknown) => error);
    expect(errorCode(changed)).toBe("42501");
  });

  it("demo: Marco makes the second factor required for sales, and Giulia must enrol at her next request", async () => {
    const giulia = await withPassword(await newPerson("Giulia", ["sales"]));
    expect(await standing(giulia)).toBe("full");
    await setRoleSecondFactor(business, COMPANY, marco, roles.sales as string, true);
    // The same session, at its next request: restricted to the second factor.
    expect(await standing(giulia)).toBe("restricted");
    expect(await proves(giulia)).toBe(false);
    const facts = await factsOf(ROLE_SECOND_FACTOR_SET_REF, roles.sales as string);
    expect(facts.map((fact) => [fact.outcome, fact.actor_name, fact.body])).toEqual([
      ["succeeded", marco.id, { previous: ["false"] }],
    ]);
    // Enrolled now: full again with the second factor.
    expect(await standing(await withSecondFactor(giulia.id))).toBe("full");
    await setRoleSecondFactor(business, COMPANY, marco, roles.sales as string, false);
    expect(
      (await readRoleRequirements(business, COMPANY, marco)).find((r) => r.id === roles.sales),
    ).toEqual({ id: roles.sales, required: false });
  });

  it("checks the roles on every request: a new role that requires it restricts an open session", async () => {
    const id = await newPerson("Luca", ["sales"]);
    const luca = await withPassword(id);
    expect(await standing(luca)).toBe("full");
    await setPersonRoles(business, COMPANY, marco, id, [roles.site_manager as string]);
    expect(await standing(luca)).toBe("restricted");
    await setPersonRoles(business, COMPANY, marco, id, [roles.sales as string]);
    expect(await standing(luca)).toBe("full");
  });

  it("lets only the owner change a role's requirement, and never the owner role's", async () => {
    const giulia = await withPassword(await newPerson("Giulia", ["sales"]));
    const denied = await setRoleSecondFactor(
      business,
      COMPANY,
      giulia,
      roles.warehouse as string,
      true,
    ).catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(ActionDeniedError);
    const owner = await setRoleSecondFactor(
      business,
      COMPANY,
      marco,
      roles.owner as string,
      false,
    ).catch((error: unknown) => error);
    expect(owner).toBeInstanceOf(ActionFailedError);
    expect((owner as ActionFailedError).recorded).toBe("failed");
    // Not even the owner of the tables can take it from the owner role.
    const direct = await withCompany(migrator, COMPANY, (client) =>
      client.query("update weft.roles set second_factor_required = false where id = $1", [
        roles.owner,
      ]),
    ).catch((error: unknown) => error);
    expect(errorCode(direct)).toBe("23514");
  });

  it("lets no Weft role clear the mark of an enrolled person, nor change whether a person is active", async () => {
    const id = await newPerson("Anna", ["sales"]);
    await withSecondFactor(id);
    const cleared = await runtime
      .query("update weft_auth.users set two_factor_enabled = false where id = $1", [id])
      .catch((error: unknown) => error);
    expect(errorCode(cleared)).toBe("42501");
    const deactivated = await runtime
      .query("update weft_auth.users set deactivated_at = now() where id = $1", [id])
      .catch((error: unknown) => error);
    expect(errorCode(deactivated)).toBe("42501");
    expect((await signInState(id))?.enrolled).toBe(true);
  });
});

describe("the owner's reset of a second factor", () => {
  it("removes the secret and the codes, closes every session of the person, and is audited", async () => {
    const id = await newPerson("Paolo Bianchi", ["site_manager"]);
    const paolo = await withSecondFactor(id);
    await keepRecoveryCodes(id);
    expect(await signInState(id)).toEqual({
      enrolled: true,
      secrets: 1,
      codes: 10,
      sessions: 1,
      active: true,
    });
    await resetSecondFactor(business, COMPANY, marco, id);
    expect(await signInState(id)).toEqual({
      enrolled: false,
      secrets: 0,
      codes: 0,
      sessions: 0,
      active: true,
    });
    expect(await standing(paolo)).toBeNull();
    const facts = await factsOf(PERSON_SECOND_FACTOR_RESET_REF, id);
    expect(facts.map((fact) => [fact.outcome, fact.actor_name, fact.body])).toEqual([
      ["succeeded", marco.id, null],
    ]);
    // A site manager must enrol again: the next password session is restricted.
    expect(await standing(await withPassword(id))).toBe("restricted");
    const access = (await readTeamAccess(business, COMPANY, marco)).find((row) => row.id === id);
    expect(access).toEqual({ id, active: true, secondFactor: false, required: true });
  });

  it("is refused to anyone but the owner, for oneself, and for a person who has none", async () => {
    const id = await newPerson("Anna", ["sales"]);
    await withSecondFactor(id);
    const giulia = await withPassword(await newPerson("Giulia", ["sales"]));
    const denied = await resetSecondFactor(business, COMPANY, giulia, id).catch(
      (error: unknown) => error,
    );
    expect(denied).toBeInstanceOf(ActionDeniedError);
    expect((await signInState(id))?.enrolled).toBe(true);
    const self = await resetSecondFactor(business, COMPANY, marco, marco.id).catch(
      (error: unknown) => error,
    );
    expect(self).toBeInstanceOf(ActionFailedError);
    expect((await signInState(marco.id))?.enrolled).toBe(true);
    const none = await resetSecondFactor(business, COMPANY, marco, giulia.id).catch(
      (error: unknown) => error,
    );
    expect(none).toBeInstanceOf(ActionFailedError);
    expect(
      (await factsOf(PERSON_SECOND_FACTOR_RESET_REF, giulia.id)).map((f) => f.outcome),
    ).toEqual(["failed"]);
  });
});

describe("deactivation", () => {
  it("closes every session at once, refuses every request and every new session, and is audited", async () => {
    const id = await newPerson("Anna", ["sales"]);
    const first = await withPassword(id);
    const second = await withPassword(id);
    expect(await standing(first)).toBe("full");
    await deactivatePerson(business, COMPANY, marco, id);
    expect(await signInState(id)).toMatchObject({ sessions: 0, active: false });
    expect(await standing(first)).toBeNull();
    expect(await proves(second)).toBe(false);
    // No session opens for a deactivated person, whatever opens it; sign-in
    // reads the account as locked, so it refuses before the database must.
    const opened = await openPasswordSession(database, id).catch((error: unknown) => error);
    expect(errorCode(opened)).toBe("WFL01");
    const read = await credentialVersionOf(runtime, emailOf(id));
    expect(read?.locked === true && read.deactivated === true, "read as deactivated").toBe(true);
    expect(
      (await factsOf(PERSON_DEACTIVATED_REF, id)).map((f) => [f.outcome, f.actor_name]),
    ).toEqual([["succeeded", marco.id]]);
    const access = (await readTeamAccess(business, COMPANY, marco)).find((row) => row.id === id);
    expect(access?.active).toBe(false);

    // Reactivated, the person signs in again with their password.
    await reactivatePerson(business, COMPANY, marco, id);
    expect(await standing(await withPassword(id))).toBe("full");
    expect((await factsOf(PERSON_REACTIVATED_REF, id)).map((f) => f.outcome)).toEqual([
      "succeeded",
    ]);
  });

  it("blocks a password reset: the open link is revoked, cannot be spent, and no new link is issued", async () => {
    const id = await newPerson("Giulia", ["sales"]);
    const open = randomUUID();
    await admin.query(
      `insert into weft_auth.password_resets (id, user_id, token_hash, credential_version, expires_at)
       values ($1, $2, $3, 1, now() + interval '30 minutes')`,
      [open, id, randomBytes(32)],
    );
    await deactivatePerson(business, COMPANY, marco, id);
    const link = await admin.query<{ revoked: boolean }>(
      "select revoked_at is not null as revoked from weft_auth.password_resets where id = $1",
      [open],
    );
    expect(link.rows[0]?.revoked).toBe(true);
    // Spending a link of a deactivated person is refused even if it were open.
    await admin.query("update weft_auth.password_resets set revoked_at = null where id = $1", [
      open,
    ]);
    const spent = await runtime
      .query("update weft_auth.password_resets set used_at = now() where id = $1", [open])
      .catch((error: unknown) => error);
    expect(errorCode(spent)).toBe("42501");
    await admin.query("update weft_auth.password_resets set revoked_at = now() where id = $1", [
      open,
    ]);
    // A new request is queued as for any address, and the worker issues nothing.
    await requestPasswordReset(runtime, COMPANY, {
      email: emailOf(id),
      locale: "it",
      linkBase: "https://weft.example/reset-password",
    });
    const handlers = passwordResetJobs(resetLinkKey("a-test-secret-of-at-least-32-characters!"));
    for (;;) {
      const pass = await runOnce(jobs, COMPANY, { handlers });
      if (pass.claimed === null) break;
    }
    const links = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft_auth.password_resets where user_id = $1",
      [id],
    );
    expect(links.rows[0]?.n).toBe(1);
    const mails = await admin.query<{ n: number }>(
      "select count(*)::integer as n from weft.external_effects where payload ->> 'to' = $1",
      [emailOf(id)],
    );
    expect(mails.rows[0]?.n).toBe(0);
  });

  it("is refused to anyone but the owner, and for oneself", async () => {
    const id = await newPerson("Luca", ["sales"]);
    const giulia = await withPassword(await newPerson("Giulia", ["sales"]));
    const denied = await deactivatePerson(business, COMPANY, giulia, id).catch(
      (error: unknown) => error,
    );
    expect(denied).toBeInstanceOf(ActionDeniedError);
    const self = await deactivatePerson(business, COMPANY, marco, marco.id).catch(
      (error: unknown) => error,
    );
    expect(self).toBeInstanceOf(ActionFailedError);
    expect((await signInState(marco.id))?.active).toBe(true);
    expect((await signInState(id))?.active).toBe(true);
  });
});

describe("the last active owner with a second factor", () => {
  it("cannot be deactivated, lose the second factor, or lose the owner role", async () => {
    // A role of the company's own that may deactivate people and reset their
    // second factor, held by someone no role requires the second factor of.
    const steward = await ownRole("Amministrazione", [
      { resource: "user", operation: "read", fields: ["name"], scope: "all" },
      { resource: "user", operation: "update", fields: ["active", "second_factor"], scope: "all" },
    ]);
    const id = await newPerson("Paolo Bianchi", []);
    await setPersonRoles(business, COMPANY, marco, id, [steward]);
    const paolo = await withPassword(id);
    expect(await standing(paolo)).toBe("full");

    const deactivate = await deactivatePerson(business, COMPANY, paolo, marco.id).catch(
      (error: unknown) => error,
    );
    expect(deactivate).toBeInstanceOf(ActionFailedError);
    expect(errorCode((deactivate as ActionFailedError).cause)).toBe("23514");
    const reset = await resetSecondFactor(business, COMPANY, paolo, marco.id).catch(
      (error: unknown) => error,
    );
    expect(reset).toBeInstanceOf(ActionFailedError);
    expect(errorCode((reset as ActionFailedError).cause)).toBe("23514");
    expect(await signInState(marco.id)).toMatchObject({ enrolled: true, active: true });

    // A second owner who has not enrolled does not count: Marco keeps the role.
    const anna = await newPerson("Anna", ["owner"]);
    const drop = await setPersonRoles(business, COMPANY, marco, marco.id, [
      roles.sales as string,
    ]).catch((error: unknown) => error);
    expect(drop).toBeInstanceOf(ActionFailedError);
    expect(errorCode((drop as ActionFailedError).cause)).toBe("23514");

    // Once Anna has enrolled, Paolo may deactivate Marco.
    await withSecondFactor(anna);
    await deactivatePerson(business, COMPANY, paolo, marco.id);
    expect((await signInState(marco.id))?.active).toBe(false);
    await reactivatePerson(business, COMPANY, paolo, marco.id);
    marco = await withSecondFactor(marco.id);
  });
});

const LINK_SECRET = "a-test-secret-of-at-least-32-characters!";
const LINK_BASE = "https://weft.example/reset-password";

/** Runs the worker until no job is left. */
async function drainJobs(): Promise<void> {
  const handlers = passwordResetJobs(resetLinkKey(LINK_SECRET));
  for (;;) {
    const pass = await runOnce(jobs, COMPANY, { handlers });
    if (pass.claimed === null) break;
  }
}

/** The number `sql` counts, read by the admin. */
async function count(sql: string, values: unknown[]): Promise<number> {
  const result = await admin.query<{ n: number }>(sql, values);
  return result.rows[0]?.n ?? -1;
}

/** The credential version of person `id`, read by the admin. */
async function versionOf(id: string): Promise<number> {
  const result = await admin.query<{ v: number }>(
    "select credential_version as v from weft_auth.users where id = $1",
    [id],
  );
  return result.rows[0]?.v ?? -1;
}

/** Waits until `condition` holds, for five seconds at most. */
async function until(condition: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; tries < 100; tries++) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("the condition never held");
}

describe("the credentials a change of the owner fences off", () => {
  it("revokes the open reset link at the reset of the second factor, and the old link opens nothing", async () => {
    const id = await newPerson("Luca", ["sales"]);
    await withSecondFactor(id);
    const links = resetLinkKey(LINK_SECRET);
    const resetId = randomUUID();
    const token = resetToken(links, resetId);
    await admin.query(
      `insert into weft_auth.password_resets (id, user_id, token_hash, credential_version, expires_at)
       select $1, u.id, $3, u.credential_version, now() + interval '30 minutes'
         from weft_auth.users u where u.id = $2`,
      [resetId, id, hashResetToken(token)],
    );
    expect(await isResetLinkUsable(runtime, links, token)).toBe(true);
    const before = await versionOf(id);
    await resetSecondFactor(business, COMPANY, marco, id);
    expect(await versionOf(id)).toBe(before + 1);
    expect(
      await count(
        "select count(*)::integer as n from weft_auth.password_resets where id = $1 and revoked_at is not null",
        [resetId],
      ),
    ).toBe(1);
    expect(await isResetLinkUsable(runtime, links, token)).toBe(false);
    // Even were it not revoked, the link names the credentials before the
    // reset: the page and the spend both refuse it.
    await admin.query("update weft_auth.password_resets set revoked_at = null where id = $1", [
      resetId,
    ]);
    expect(await isResetLinkUsable(runtime, links, token)).toBe(false);
    const done = await completePasswordReset(runtime, COMPANY, links, { token }, fixtureHash);
    expect(done.ok).toBe(false);
    await admin.query("update weft_auth.password_resets set revoked_at = now() where id = $1", [
      resetId,
    ]);
  });

  it("counts for nobody a refused sign-in that read the person before a deactivation committed, and sends no notice", async () => {
    const id = await newPerson("Anna", ["sales"]);
    const email = emailOf(id);
    // One failure short of the lock (5 by default).
    for (let n = 0; n < 4; n++) {
      await recordSignInFailure(runtime, COMPANY, email, await credentialVersionOf(runtime, email));
    }
    const failures = () =>
      count("select count(*)::integer as n from weft_auth.sign_in_failures where user_id = $1", [
        id,
      ]);
    expect(await failures()).toBe(4);
    // The sign-in reads the person, then the deactivation commits, then the
    // password turns out wrong (or the session it opens is refused).
    const read = await credentialVersionOf(runtime, email);
    expect(read?.deactivated).toBe(false);
    await deactivatePerson(business, COMPANY, marco, id);
    const counted = await recordSignInFailure(runtime, COMPANY, email, read);
    expect(counted.locked).toBe(false);
    expect(await failures()).toBe(4);
    expect(
      await count("select count(*)::integer as n from weft_auth.account_locks where user_id = $1", [
        id,
      ]),
    ).toBe(0);
    expect(
      await count(
        "select count(*)::integer as n from weft.external_effects where payload ->> 'to' = $1",
        [email],
      ),
    ).toBe(0);
  });

  it("makes a reset request queued before a deactivation, or during it, stale after the reactivation; a new request issues one link", async () => {
    const id = await newPerson("Paolo Bianchi", ["sales"]);
    const email = emailOf(id);
    const links = () =>
      count("select count(*)::integer as n from weft_auth.password_resets where user_id = $1", [
        id,
      ]);
    const mails = () =>
      count(
        "select count(*)::integer as n from weft.external_effects where payload ->> 'to' = $1",
        [email],
      );
    await requestPasswordReset(runtime, COMPANY, { email, locale: "it", linkBase: LINK_BASE });
    await deactivatePerson(business, COMPANY, marco, id);
    // Queued while the person is deactivated: only the reactivation's own
    // raise of the credential version makes it stale.
    await requestPasswordReset(runtime, COMPANY, { email, locale: "en", linkBase: LINK_BASE });
    await reactivatePerson(business, COMPANY, marco, id);
    await drainJobs();
    expect(await links()).toBe(0);
    expect(await mails()).toBe(0);
    await requestPasswordReset(runtime, COMPANY, { email, locale: "en", linkBase: LINK_BASE });
    await drainJobs();
    expect(await links()).toBe(1);
    expect(await mails()).toBe(1);
  });
});

describe("the owner's changes against the steps of the person", () => {
  /** Proves `who`'s session, runs `between` from elsewhere, then `read`, in one transaction. */
  async function readAfter(
    who: WebActor,
    read: string,
    between: () => Promise<void>,
  ): Promise<string> {
    const client = await business.connect();
    try {
      await client.query("begin");
      await client.query("select pg_catalog.set_config('weft.company_id', $1, true)", [COMPANY]);
      await client.query("select weft.prove_session($1)", [who.credential.session]);
      await between();
      return await client.query(`select * from ${read}`).then(
        () => "read",
        (error: unknown) => errorCode(error) ?? "failed",
      );
    } finally {
      await client.query("rollback");
      client.release();
    }
  }

  it("take the person's sessions before the person's row, as a second-factor step does: an overlap never deadlocks", async () => {
    const id = await newPerson("Giulia", ["sales"]);
    const giulia = await withSecondFactor(id);
    // A step of Giulia's session (enrolment, the code of the app, a recovery
    // code, a password change): it holds her session, then takes her row.
    const step = await database.connect("admin");
    await step.query("begin");
    await step.query("select id from weft_auth.sessions where token = $1 for update", [
      giulia.credential.session,
    ]);
    const reset = resetSecondFactor(business, COMPANY, marco, id).then(
      () => "done",
      (error: unknown) =>
        errorCode((error as { cause?: unknown }).cause) ?? errorCode(error) ?? "failed",
    );
    await until(
      async () =>
        (await count(
          "select count(*)::integer as n from pg_catalog.pg_stat_activity where usename = $1 and wait_event_type = 'Lock'",
          [BUSINESS_ROLE],
        )) > 0,
    );
    const took = await step
      .query("update weft_auth.users set updated_at = now() where id = $1", [id])
      .then(
        () => "took",
        (error: unknown) => errorCode(error) ?? "failed",
      );
    await step.query(took === "took" ? "commit" : "rollback");
    expect([took, await reset]).toEqual(["took", "done"]);
    expect(await signInState(id)).toMatchObject({ enrolled: false, sessions: 0 });
  });

  /**
   * A change that closes every session of person `id`, run as `role`, while a
   * session it finds (`found`) is held elsewhere: the change waits for it, a
   * sign-in commits a new session meanwhile, and a step takes that one and
   * then the person's row, after the change has the row. What the step and the
   * change end with, and the token of the late session.
   */
  async function lateSession(
    id: string,
    found: string,
    role: string,
    change: () => Promise<unknown>,
  ): Promise<{ step: string; change: string; late: string }> {
    const holder = await database.connect("admin");
    const step = await database.connect("admin");
    try {
      await holder.query("begin");
      await holder.query("select id from weft_auth.sessions where token = $1 for update", [found]);
      const changed = change().then(
        () => "done",
        (error: unknown) =>
          errorCode((error as { cause?: unknown }).cause) ?? errorCode(error) ?? "failed",
      );
      await until(
        async () =>
          (await count(
            `select count(*)::integer as n from pg_catalog.pg_stat_activity
              where datname = current_database() and usename = $1 and wait_event_type = 'Lock'`,
            [role],
          )) > 0,
      );
      // The sign-in commits while the change waits for the session it found.
      const late = await openPasswordSession(database, id);
      await step.query("begin");
      await step.query("select id from weft_auth.sessions where token = $1 for update", [late]);
      let over = false;
      void changed.then(() => {
        over = true;
      });
      await holder.query("commit");
      // The step goes for the person's row only once the change has it, or is
      // over: a step that took the row first would commit before the change
      // closes the sessions, and leave the late one free for it to close.
      await until(async () => over || (await rowHeld(id)));
      const took = await step
        .query("update weft_auth.users set updated_at = now() where id = $1", [id])
        .then(
          () => "took",
          (error: unknown) => errorCode(error) ?? "failed",
        );
      await step.query(took === "took" ? "commit" : "rollback");
      return { step: took, change: await changed, late };
    } finally {
      await holder.end().catch(() => undefined);
      await step.end().catch(() => undefined);
    }
  }

  /**
   * Whether another transaction holds the row of person `id`: the admin asks
   * for it without waiting, and lets it go at once when it gets it.
   */
  async function rowHeld(id: string): Promise<boolean> {
    return admin.query("select 1 from weft_auth.users where id = $1 for update nowait", [id]).then(
      () => false,
      (error: unknown) => {
        if (errorCode(error) === "55P03") return true;
        throw error;
      },
    );
  }

  /** Whether the session with `token` is still a row, read by the admin. */
  async function sessionKept(token: string): Promise<boolean> {
    return (
      (await count("select count(*)::integer as n from weft_auth.sessions where token = $1", [
        token,
      ])) === 1
    );
  }

  it("never deadlock with a session opened while they wait for the sessions they found: it is closed or worth nothing, and goes at the next session", async () => {
    const changes = {
      reset: (id: string) => resetSecondFactor(business, COMPANY, marco, id),
      deactivation: (id: string) => deactivatePerson(business, COMPANY, marco, id),
    };
    for (const [name, change] of Object.entries(changes)) {
      const id = await newPerson("Giulia", ["sales"]);
      const giulia = await withSecondFactor(id);
      const before = await versionOf(id);
      const race = await lateSession(id, giulia.credential.session, BUSINESS_ROLE, () =>
        change(id),
      );
      expect([name, race.step, race.change]).toEqual([name, "took", "done"]);
      expect(await versionOf(id)).toBe(before + 1);
      // The session the change found is closed; the late one, which the step
      // held, is worth nothing.
      expect(await sessionKept(giulia.credential.session)).toBe(false);
      expect(
        await standing({
          kind: "user",
          id,
          credential: { kind: "web" as const, session: race.late },
        }),
      ).toBe(null);
      expect(
        await proves({
          kind: "user",
          id,
          credential: { kind: "web" as const, session: race.late },
        }),
      ).toBe(false);
      // The person's next session removes it.
      if (name === "deactivation") await reactivatePerson(business, COMPANY, marco, id);
      await openPasswordSession(database, id);
      expect([name, await sessionKept(race.late)]).toEqual([name, false]);
    }
  });

  it("of a password reset and a change of password never deadlock with a session opened while they wait either", async () => {
    const links = resetLinkKey(LINK_SECRET);
    const changes = {
      "password reset": async (id: string) => {
        const resetId = randomUUID();
        const token = resetToken(links, resetId);
        await admin.query(
          `insert into weft_auth.password_resets (id, user_id, token_hash, credential_version, expires_at)
           select $1, u.id, $3, u.credential_version, now() + interval '30 minutes'
             from weft_auth.users u where u.id = $2`,
          [resetId, id, hashResetToken(token)],
        );
        return () => completePasswordReset(runtime, COMPANY, links, { token }, fixtureHash);
      },
      "change of password": async (id: string, session: string) => () =>
        changePassword(
          runtime,
          COMPANY,
          { userId: id, sessionToken: session },
          async () => true,
          fixtureHash,
        ),
    };
    for (const [name, prepare] of Object.entries(changes)) {
      const id = await newPerson("Anna", ["sales"]);
      const anna = await withSecondFactor(id);
      const before = await versionOf(id);
      const change = await prepare(id, anna.credential.session);
      let outcome: unknown;
      const race = await lateSession(id, anna.credential.session, RUNTIME_ROLE, async () => {
        outcome = await change();
      });
      expect([name, race.step, race.change]).toEqual([name, "took", "done"]);
      expect([name, (outcome as { ok?: boolean }).ok]).toEqual([name, true]);
      expect(await versionOf(id)).toBe(before + 1);
      expect(await sessionKept(anna.credential.session)).toBe(false);
      expect(
        await standing({
          kind: "user",
          id,
          credential: { kind: "web" as const, session: race.late },
        }),
      ).toBe(null);
      await openPasswordSession(database, id);
      expect([name, await sessionKept(race.late)]).toEqual([name, false]);
    }
  });

  it("are seen by every read in the transaction of a proof: a change after the proof refuses the read", async () => {
    const id = await newPerson("Luca", ["sales"]);
    const luca = await withPassword(id);
    const reads = [
      "weft.my_bundles()",
      "weft.team_members()",
      "weft.sites_for()",
      "weft.roles_for()",
      "weft.team_access()",
      "weft.role_second_factor()",
      // The reads of the lock of 0012_grants_followup that answer Luca: the
      // thresholds refuse him anyway, see the test after this one.
      "weft.manages_lockout()",
      "weft.locked_accounts_for()",
    ];
    for (const read of reads) {
      // Before any change, each read answers.
      expect([read, await readAfter(luca, read, async () => {})]).toEqual([read, "read"]);
      const answer = await readAfter(luca, read, () =>
        setRoleSecondFactor(business, COMPANY, marco, roles.sales as string, true),
      );
      await setRoleSecondFactor(business, COMPANY, marco, roles.sales as string, false);
      expect([read, answer]).toEqual([read, "42501"]);
    }
    // The same for a deactivation between the proof and the read.
    const answer = await readAfter(luca, "weft.team_members()", () =>
      deactivatePerson(business, COMPANY, marco, id),
    );
    expect(answer).toBe("42501");
    await reactivatePerson(business, COMPANY, marco, id);
  });

  it("are seen by the reads of the lock too: an owner deactivated after the proof is refused the thresholds and the locked accounts", async () => {
    // An empty lock scan must still prove the session. A SQL join may skip
    // the proof altogether when there are no candidate rows.
    await admin.query("delete from weft_auth.account_locks");
    await admin.query("analyze weft_auth.account_locks, weft_auth.users");
    const id = await newPerson("Paolo Bianchi", ["owner"]);
    const reads = [
      "weft.manages_lockout()",
      "weft.lockout_settings_for()",
      "weft.locked_accounts_for()",
    ];
    for (const read of reads) {
      // The deactivation closes his sessions: a new one for each read.
      const paolo = await withSecondFactor(id);
      // Before any change, each read answers the owner.
      expect([read, await readAfter(paolo, read, async () => {})]).toEqual([read, "read"]);
      const answer = await readAfter(paolo, read, () =>
        deactivatePerson(business, COMPANY, marco, id),
      );
      await reactivatePerson(business, COMPANY, marco, id);
      expect([read, answer]).toEqual([read, "42501"]);
    }
  });

  /** Waits until a backend of `role` waits for a row lock that `holder` does not hold. */
  async function waitingPast(role: string, holder: pg.Client): Promise<void> {
    const pid = (holder as unknown as { processID: number }).processID;
    await until(
      async () =>
        (await count(
          `select count(*)::integer as n from pg_catalog.pg_stat_activity a
            where a.datname = current_database() and a.usename = $1
              and a.wait_event_type = 'Lock'
              and not ($2 = any (pg_catalog.pg_blocking_pids(a.pid)))`,
          [role, pid],
        )) > 0,
    );
  }

  /** The keys of the second factor in these tests, and a secret of the app sealed for `id`. */
  const stepKeys = twoFactorKeys("the sign-in secret of the S11 tests, long enough");
  async function knownSecret(id: string): Promise<Buffer> {
    const secret = randomBytes(20);
    await admin.query("update weft_auth.two_factors set secret = $2 where user_id = $1", [
      id,
      sealTotpSecret(stepKeys, id, secret),
    ]);
    return secret;
  }

  it("take the person's row before the second factor's rows in a real step: a step of a late session and the owner's reset never deadlock, and nothing is half done", async () => {
    const code = "ABCD-EFGH-JKMN-PQRS";
    const steps = {
      "code of the app": async (id: string, session: string) => {
        const secret = await knownSecret(id);
        return () =>
          verifyTotpCode(runtime, COMPANY, stepKeys, {
            userId: id,
            sessionToken: session,
            code: totpCode(secret, totpStep(Date.now())),
          });
      },
      "recovery code": async (id: string, session: string) => {
        await admin.query(
          "insert into weft_auth.recovery_codes (user_id, code_hash) values ($1, $2)",
          [id, hashRecoveryCode(id, normalizeRecoveryCode(code) as string)],
        );
        return () => useRecoveryCode(runtime, COMPANY, { userId: id, sessionToken: session, code });
      },
    };
    for (const [name, prepare] of Object.entries(steps)) {
      const id = await newPerson("Giulia", ["sales"]);
      const giulia = await withSecondFactor(id);
      const holder = await database.connect("admin");
      const factor = await database.connect("admin");
      try {
        // The reset waits for a session it found.
        await holder.query("begin");
        await holder.query("select id from weft_auth.sessions where token = $1 for update", [
          giulia.credential.session,
        ]);
        const reset = resetSecondFactor(business, COMPANY, marco, id).then(
          () => "done",
          (error: unknown) =>
            errorCode((error as { cause?: unknown }).cause) ?? errorCode(error) ?? "failed",
        );
        await until(
          async () =>
            (await count(
              `select count(*)::integer as n from pg_catalog.pg_stat_activity
                where datname = current_database() and usename = $1 and wait_event_type = 'Lock'`,
              [BUSINESS_ROLE],
            )) > 0,
        );
        // Meanwhile Giulia signs in again, and a step of that session starts
        // while something else holds the secret of her app.
        const late = await openPasswordSession(database, id);
        const run = await prepare(id, late);
        await factor.query("begin");
        await factor.query("select 1 from weft_auth.two_factors where user_id = $1 for update", [
          id,
        ]);
        const stepped = run().then(
          (result) => (result.ok ? "done" : result.reason),
          (error: unknown) =>
            errorCode((error as { cause?: unknown }).cause) ?? errorCode(error) ?? "failed",
        );
        await until(
          async () =>
            (await count(
              `select count(*)::integer as n from pg_catalog.pg_stat_activity
                where datname = current_database() and usename = $1 and wait_event_type = 'Lock'`,
              [RUNTIME_ROLE],
            )) > 0,
        );
        // The reset goes on, to the person's row and the rows of her second factor.
        await holder.query("commit");
        await waitingPast(BUSINESS_ROLE, holder);
        await factor.query("commit");
        expect([name, await stepped, await reset]).toEqual([name, "done", "done"]);
        // All of the reset, and nothing of the step outlives it.
        expect([name, await signInState(id)]).toEqual([
          name,
          { enrolled: false, secrets: 0, codes: 0, sessions: 0, active: true },
        ]);
      } finally {
        await holder.end().catch(() => undefined);
        await factor.end().catch(() => undefined);
      }
    }
  });

  it("refuse a wrong code of the app from a session a deactivation left as a row: the count and the lock stay as they are", async () => {
    const id = await newPerson("Luca", ["sales"]);
    const luca = await withSecondFactor(id);
    const secret = await knownSecret(id);
    const race = await lateSession(id, luca.credential.session, BUSINESS_ROLE, () =>
      deactivatePerson(business, COMPANY, marco, id),
    );
    expect([race.step, race.change]).toEqual(["took", "done"]);
    await reactivatePerson(business, COMPANY, marco, id);
    expect(await sessionKept(race.late)).toBe(true);
    const attempts = () =>
      admin
        .query<{ failed_attempts: number; locked: boolean }>(
          "select failed_attempts, locked_at is not null as locked from weft_auth.two_factors where user_id = $1",
          [id],
        )
        .then((result) => result.rows[0]);
    const before = await attempts();
    const right = totpCode(secret, totpStep(Date.now()));
    const wrong = right === "000000" ? "000001" : "000000";
    const answer = await verifyTotpCode(runtime, COMPANY, stepKeys, {
      userId: id,
      sessionToken: race.late,
      code: wrong,
    });
    expect(answer.ok).toBe(false);
    expect(await attempts()).toEqual(before);
  });

  it("refuse a change of password from a session another change left as a row, before and after the current password is checked: the later password stays", async () => {
    const id = await newPerson("Anna", ["sales"]);
    const anna = await withSecondFactor(id);
    const passwordIs = (hash: string) =>
      count(
        `select count(*)::integer as n from weft_auth.accounts
          where user_id = $1 and provider_id = 'credential' and password = $2`,
        [id, hash],
      ).then((n) => n === 1);
    const holder = await database.connect("admin");
    const step = await database.connect("admin");
    try {
      // Another change of Anna's password, from her session, waits for that session.
      await holder.query("begin");
      await holder.query("select id from weft_auth.sessions where token = $1 for update", [
        anna.credential.session,
      ]);
      const later = changePassword(
        runtime,
        COMPANY,
        { userId: id, sessionToken: anna.credential.session },
        async () => true,
        async () => "hash-of-the-later-password",
      );
      await until(
        async () =>
          (await count(
            `select count(*)::integer as n from pg_catalog.pg_stat_activity
              where datname = current_database() and usename = $1 and wait_event_type = 'Lock'`,
            [RUNTIME_ROLE],
          )) > 0,
      );
      // Meanwhile a new full session of hers starts a change: its current
      // password checks out before the other change commits.
      const late = await openFullSession(database, id);
      let checked!: () => void;
      const checking = new Promise<void>((resolve) => {
        checked = resolve;
      });
      let resume!: () => void;
      const resumed = new Promise<void>((resolve) => {
        resume = resolve;
      });
      const earlier = changePassword(
        runtime,
        COMPANY,
        { userId: id, sessionToken: late },
        async () => {
          checked();
          await resumed;
          return true;
        },
        async () => "hash-of-the-earlier-change",
      );
      await checking;
      // A step holds the new session while the other change commits, which
      // leaves it as a row, under the old credentials.
      await step.query("begin");
      await step.query("select id from weft_auth.sessions where token = $1 for update", [late]);
      await holder.query("commit");
      expect((await later).ok).toBe(true);
      await step.query("rollback");
      expect(await sessionKept(late)).toBe(true);
      resume();
      expect((await earlier).ok).toBe(false);
      expect(await passwordIs("hash-of-the-later-password")).toBe(true);
      // Sent again, it is refused before the current password is checked.
      let asked = false;
      const again = await changePassword(
        runtime,
        COMPANY,
        { userId: id, sessionToken: late },
        async () => {
          asked = true;
          return true;
        },
        async () => "hash-of-the-earlier-change",
      );
      expect([again.ok, asked]).toEqual([false, false]);
      expect(await passwordIs("hash-of-the-later-password")).toBe(true);
    } finally {
      await holder.end().catch(() => undefined);
      await step.end().catch(() => undefined);
    }
  });
});

describe("a session a sign-in provider opened", () => {
  it("stays one through the second-factor step that replaces it, and is then full", async () => {
    const id = await newPerson("Anna", ["sales"]);
    await withSecondFactor(id);
    const code = "ABCD-EFGH-JKMN-PQRS";
    await admin.query("insert into weft_auth.recovery_codes (user_id, code_hash) values ($1, $2)", [
      id,
      hashRecoveryCode(id, normalizeRecoveryCode(code) as string),
    ]);
    const provider = await openPasswordSession(database, id, "provider");
    expect(
      await standing({ kind: "user", id, credential: { kind: "web" as const, session: provider } }),
    ).toBe("restricted");
    const step = await useRecoveryCode(runtime, COMPANY, {
      userId: id,
      sessionToken: provider,
      code,
    });
    expect(step.ok).toBe(true);
    const token = step.ok ? step.sessionToken : "";
    const opened = await admin.query<{ first_factor: string }>(
      "select first_factor from weft_auth.sessions where token = $1",
      [token],
    );
    expect(opened.rows.map((row) => row.first_factor)).toEqual(["provider"]);
    expect(
      await standing({ kind: "user", id, credential: { kind: "web" as const, session: token } }),
    ).toBe("full");
  });
});

describe("the upgrade from S10", () => {
  /**
   * A database migrated up to S10 and its follow-up (0012_grants_followup), with
   * the company of the fixtures; `run` then migrates it.
   */
  async function atS10(
    run: (s10: {
      database: TestDatabase;
      company: string;
      runtime: pg.Pool;
      business: pg.Pool;
      admin: pg.Client;
      finish: () => Promise<void>;
    }) => Promise<void>,
  ): Promise<void> {
    const before = await createTestDatabase({ migrate: false });
    const pools: pg.Pool[] = [];
    try {
      const shipped = await loadShippedMigrations();
      const at = shipped.findIndex((migration) => migration.name === "0013_required_second_factor");
      expect(at).toBeGreaterThan(0);
      const owner = await before.connect(MIGRATOR_ROLE);
      await migrate(owner, shipped.slice(0, at));
      const s10runtime = new pg.Pool({ connectionString: before.urlFor(RUNTIME_ROLE), max: 2 });
      const s10business = new pg.Pool({ connectionString: before.urlFor(BUSINESS_ROLE), max: 2 });
      pools.push(s10runtime, s10business);
      const company = randomUUID();
      await withCompany(s10runtime, company, (client) =>
        client.query("insert into weft.companies (id, name) values ($1, 'Bottega Esempio')", [
          company,
        ]),
      );
      await run({
        database: before,
        company,
        runtime: s10runtime,
        business: s10business,
        admin: await before.connect("admin"),
        finish: async () => {
          await migrate(owner, shipped);
        },
      });
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
      await before.drop();
    }
  }

  // Shared-runner CI duration reached 4050 ms, including database creation.
  it("adds the fields of S11 to the owner's bundles and keeps every field another migration added", async () => {
    await atS10(async ({ company, admin: s10admin, finish }) => {
      // The S10 follow-up (0012_grants_followup) gave the owner "lock" before
      // this migration runs.
      const lockBefore = await s10admin.query<{ fields: string[] }>(
        `select g.fields from weft.role_grants g join weft.roles r on r.id = g.role_id
          where r.company_id = $1 and r.ready_key = 'owner' and g.resource = 'user'
            and g.operation in ('read', 'update') and g.scope = 'all'`,
        [company],
      );
      expect(lockBefore.rows.map((row) => row.fields.includes("lock"))).toEqual([true, true]);
      await finish();
      const ready = await s10admin.query<{ resource: string; operation: string; fields: string[] }>(
        `select resource, operation, fields from weft_meta.ready_role_grants
          where role_key = 'owner' and resource in ('user', 'role') and scope = 'all'
          order by resource, operation`,
      );
      const deployed = await s10admin.query<{
        resource: string;
        operation: string;
        fields: string[];
      }>(
        `select g.resource, g.operation, g.fields from weft.role_grants g
           join weft.roles r on r.id = g.role_id
          where r.company_id = $1 and r.ready_key = 'owner' and g.resource in ('user', 'role')
            and g.scope = 'all'
          order by g.resource, g.operation`,
        [company],
      );
      for (const rows of [ready.rows, deployed.rows]) {
        const fields = Object.fromEntries(
          rows.map((row) => [`${row.resource} ${row.operation}`, [...row.fields].sort()]),
        );
        expect(fields).toEqual({
          "role create": ["grants", "name"],
          "role read": ["grants", "name", "second_factor"],
          "role update": ["second_factor"],
          "user create": ["email", "name"],
          "user read": ["active", "email", "lock", "name", "roles", "second_factor", "sites"],
          "user update": ["active", "email", "lock", "name", "roles", "second_factor", "sites"],
        });
      }
    });
  }, 15_000);

  // Shared-runner CI duration reached 4316 ms, including database creation.
  it("keeps the owner's lock of the S10 follow-up: after both migrations the owner reads the thresholds and the locked accounts, and unlocks", async () => {
    await atS10(async (s10) => {
      const code = await issueInstallCode(s10.runtime, s10.company);
      const marcoId = await createOwner(
        s10.runtime,
        s10.company,
        { code, name: "Marco", email: "marco@bottega-esempio.example" },
        fixtureHash,
      );
      const marcoS10: WebActor = {
        kind: "user",
        id: marcoId,
        credential: { kind: "web" as const, session: await openFullSession(s10.database, marcoId) },
      };
      const giuliaId = await createPerson(
        s10.business,
        s10.company,
        marcoS10,
        { name: "Giulia", email: "giulia@bottega-esempio.example" },
        fixtureHash,
      );
      // Giulia's account is locked before the upgrade.
      await s10.admin.query(
        `insert into weft_auth.account_locks (user_id, locked_at, locked_until)
         values ($1, now(), now() + interval '15 minutes')`,
        [giuliaId],
      );
      expect(await isCompanyOwner(s10.business, s10.company, marcoS10)).toBe(true);
      await s10.finish();

      // Marco enrolled the second factor, so his full session keeps every check.
      const marco: WebActor = {
        kind: "user",
        id: marcoId,
        credential: { kind: "web" as const, session: await openFullSession(s10.database, marcoId) },
      };
      expect(await isCompanyOwner(s10.business, s10.company, marco)).toBe(true);
      expect(
        (await lockoutSettingsFor(s10.business, s10.company, marco)).maxFailures,
      ).toBeGreaterThan(0);
      const locked = await lockedAccounts(s10.business, s10.company, marco);
      expect(locked.map((account) => account.userId)).toEqual([giuliaId]);
      expect(
        await unlockAccount(s10.business, s10.company, { actor: marco, userId: giuliaId }),
      ).toBe(true);
      expect((await lockedAccounts(s10.business, s10.company, marco)).length).toBe(0);
    });
  }, 15_000);

  // Shared-runner CI duration reached 4061 ms, including database creation.
  it("keeps a company whose owner role passed to a person who has not enrolled: she enrols, and the team opens for her", async () => {
    await atS10(async (s10) => {
      const code = await issueInstallCode(s10.runtime, s10.company);
      const marcoId = await createOwner(
        s10.runtime,
        s10.company,
        { code, name: "Marco", email: "marco@bottega-esempio.example" },
        fixtureHash,
      );
      const marcoS10: WebActor = {
        kind: "user",
        id: marcoId,
        credential: { kind: "web" as const, session: await openFullSession(s10.database, marcoId) },
      };
      const owner = (await readRoles(s10.business, s10.company, marcoS10)).find(
        (role) => role.readyKey === "owner",
      )?.id as string;
      // In S10 Marco gives the owner role to Giulia, who has not enrolled, and
      // gives it up himself.
      const giuliaId = await createPerson(
        s10.business,
        s10.company,
        marcoS10,
        { name: "Giulia", email: "giulia@bottega-esempio.example" },
        fixtureHash,
      );
      await setPersonRoles(s10.business, s10.company, marcoS10, giuliaId, [owner]);
      await setPersonRoles(s10.business, s10.company, marcoS10, marcoId, []);
      await s10.finish();

      // After the upgrade her password session reaches only the enrolment.
      const password: WebActor = {
        kind: "user",
        id: giuliaId,
        credential: {
          kind: "web" as const,
          session: await openPasswordSession(s10.database, giuliaId),
        },
      };
      expect(await sessionStanding(s10.runtime, s10.company, password.credential.session)).toBe(
        "restricted",
      );
      const refused = await readTeam(s10.business, s10.company, password).catch(
        (error: unknown) => error,
      );
      expect(errorCode(refused)).toBe("42501");
      // Once she has enrolled, she is a protected owner: the team opens, and
      // she can change it.
      const giulia: WebActor = {
        kind: "user",
        id: giuliaId,
        credential: {
          kind: "web" as const,
          session: await openFullSession(s10.database, giuliaId),
        },
      };
      expect(await sessionStanding(s10.runtime, s10.company, giulia.credential.session)).toBe(
        "full",
      );
      expect((await readTeam(s10.business, s10.company, giulia)).length).toBe(2);
      const sales = (await readRoles(s10.business, s10.company, giulia)).find(
        (role) => role.readyKey === "sales",
      )?.id as string;
      await setPersonRoles(s10.business, s10.company, giulia, marcoId, [sales]);
    });
  }, 15_000);
});
