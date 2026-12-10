// SPDX-License-Identifier: AGPL-3.0-only
// Provisioning against roles that already exist in a bad state. Every test uses
// its own throwaway role names, so it can damage its roles without touching
// weft_migrator, weft_runtime, weft_jobs and weft_business, which other test
// files share.
import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { provisionDatabase, provisionRoles, type RoleNames } from "../../src/admin.ts";

const PREFIX = `weft_p${randomBytes(4).toString("hex")}`;
let sequence = 0;
const roleSets: RoleNames[] = [];
const extraRoles: string[] = [];
const databases: string[] = [];

let admin: pg.Client;
/** A database owned by the admin, so not a Weft database. */
let other: string;
let otherAdmin: pg.Client;

function adminUrl(database?: string): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required for the database tests");
  if (database === undefined) return url;
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

function roleNames(): RoleNames {
  const id = `${PREFIX}_${sequence++}`;
  const names = {
    migrator: `${id}_migrator`,
    runtime: `${id}_runtime`,
    jobs: `${id}_jobs`,
    business: `${id}_business`,
  };
  roleSets.push(names);
  return names;
}

const ident = (name: string) => admin.escapeIdentifier(name);

beforeAll(async () => {
  admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  other = `${PREFIX}_other`;
  databases.push(other);
  await admin.query(`create database ${ident(other)}`);
  otherAdmin = new pg.Client({ connectionString: adminUrl(other) });
  await otherAdmin.connect();
});

afterAll(async () => {
  await otherAdmin?.end();
  // Databases first: a role cannot be dropped while objects or privileges in a
  // database depend on it.
  for (const database of databases) {
    await admin.query(`drop database if exists ${ident(database)} with (force)`);
  }
  for (const names of roleSets) {
    for (const role of [names.business, names.jobs, names.runtime, names.migrator]) {
      await admin.query(`drop role if exists ${ident(role)}`);
    }
  }
  for (const role of extraRoles) await admin.query(`drop role if exists ${ident(role)}`);
  await admin?.end();
});

async function memberships(role: string): Promise<string[]> {
  const result = await admin.query<{ name: string }>(
    `select g.rolname::text as name from pg_catalog.pg_auth_members m
       join pg_catalog.pg_roles g on g.oid = m.roleid
       join pg_catalog.pg_roles r on r.oid = m.member
      where r.rolname = $1`,
    [role],
  );
  return result.rows.map((row) => row.name);
}

describe("provisioning", () => {
  it("creates the roles with safe attributes and resets the attributes of existing ones", async () => {
    const names = roleNames();
    await provisionRoles(admin, names);
    await admin.query(`alter role ${ident(names.runtime)} superuser bypassrls`);

    await provisionRoles(admin, names);

    const roles = await admin.query(
      `select rolname, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication,
              rolinherit, rolcanlogin
         from pg_catalog.pg_roles where rolname = any ($1) order by rolname`,
      [[names.migrator, names.runtime, names.jobs, names.business]],
    );
    expect(roles.rows).toHaveLength(4);
    for (const role of roles.rows) {
      expect(role).toMatchObject({
        rolsuper: false,
        rolbypassrls: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
        rolinherit: false,
        rolcanlogin: true,
      });
    }
  });

  it("refuses an existing role that is a member of another role, and changes nothing", async () => {
    const names = roleNames();
    await provisionRoles(admin, names);
    await admin.query(`grant ${ident(names.migrator)} to ${ident(names.runtime)}`);
    await admin.query(`alter role ${ident(names.jobs)} createdb`);

    await expect(provisionRoles(admin, names)).rejects.toThrow(
      `${names.runtime} is a member of ${names.migrator}`,
    );
    await expect(provisionDatabase(admin, `${PREFIX}_never`, names)).rejects.toThrow(
      "is a member of",
    );

    // Nothing was repaired or created: an operator must look at these roles.
    expect(await memberships(names.runtime)).toEqual([names.migrator]);
    const jobs = await admin.query(
      "select rolcreatedb from pg_catalog.pg_roles where rolname = $1",
      [names.jobs],
    );
    expect(jobs.rows[0]?.rolcreatedb).toBe(true);
    const created = await admin.query("select 1 from pg_catalog.pg_database where datname = $1", [
      `${PREFIX}_never`,
    ]);
    expect(created.rowCount).toBe(0);
  });

  it("refuses an existing runtime role that owns an object", async () => {
    const names = roleNames();
    await provisionRoles(admin, names);
    await otherAdmin.query(
      `create schema ${ident(`${names.runtime}_s`)} authorization ${ident(names.runtime)}`,
    );

    await expect(provisionRoles(admin, names)).rejects.toThrow(
      `${names.runtime} owns 1 object(s) in database "${other}"`,
    );
  });

  it("refuses an existing runtime role with privileges outside the Weft databases", async () => {
    const names = roleNames();
    await provisionRoles(admin, names);
    await otherAdmin.query(`grant create on schema public to ${ident(names.jobs)}`);

    await expect(provisionRoles(admin, names)).rejects.toThrow(
      `${names.jobs} holds privileges in database "${other}", which is not a Weft database`,
    );
  });

  it("refuses a runtime role with more than CONNECT on a Weft database", async () => {
    const names = roleNames();
    const weft = `${PREFIX}_weft`;
    databases.push(weft);
    await provisionRoles(admin, names);
    await provisionDatabase(admin, weft, names);
    await admin.query(`grant temporary on database ${ident(weft)} to ${ident(names.runtime)}`);

    await expect(provisionDatabase(admin, weft, names)).rejects.toThrow(
      `${names.runtime} has TEMPORARY on database "${weft}"`,
    );
    await expect(provisionRoles(admin, names)).rejects.toThrow("has TEMPORARY on database");
  });

  it("accepts the roles again once an operator removed what made them unsafe", async () => {
    const names = roleNames();
    await provisionRoles(admin, names);
    await admin.query(`grant ${ident(names.migrator)} to ${ident(names.jobs)}`);
    await expect(provisionRoles(admin, names)).rejects.toThrow("is a member of");

    await admin.query(`revoke ${ident(names.migrator)} from ${ident(names.jobs)}`);

    await expect(provisionRoles(admin, names)).resolves.toBeUndefined();
  });

  it("refuses an admin connection that is not a superuser, even with CREATEROLE and CREATEDB", async () => {
    const delegated = `${PREFIX}_admin`;
    extraRoles.push(delegated);
    await admin.query(`create role ${ident(delegated)} login createrole createdb`);
    const parsed = new URL(adminUrl());
    parsed.username = delegated;
    parsed.password = "";
    const client = new pg.Client({ connectionString: parsed.toString() });
    await client.connect();
    try {
      const names = roleNames();
      await expect(provisionRoles(client, names)).rejects.toThrow(
        `provisioning needs a superuser connection, and "${delegated}" is not one`,
      );
      await expect(provisionDatabase(client, `${PREFIX}_never`, names)).rejects.toThrow(
        "provisioning needs a superuser connection",
      );
      const created = await admin.query("select 1 from pg_catalog.pg_roles where rolname = $1", [
        names.runtime,
      ]);
      expect(created.rowCount).toBe(0);
    } finally {
      await client.end();
    }
  });
});
