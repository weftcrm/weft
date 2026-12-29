// SPDX-License-Identifier: AGPL-3.0-only

import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { loadShippedMigrations, migrate } from "../../src/admin.ts";
import {
  BUSINESS_ROLE,
  checkContactDuplicates,
  createContact,
  createOwner,
  createPerson,
  createSite,
  issueInstallCode,
  JOBS_ROLE,
  MIGRATOR_ROLE,
  mergeContacts,
  personRights,
  publishContactFields,
  RecordInputError,
  RUNTIME_ROLE,
  readContactCustomFields,
  readContactCustomSettings,
  readRecordHistory,
  readRecordTypes,
  readRoles,
  runOnce,
  searchAuditActor,
  searchContactIndex,
  setContactCustomValue,
  setPersonRoles,
  setPersonSites,
  undoHistory,
  withCompany,
} from "../../src/index.ts";
import type { WebActor } from "../../src/testing.ts";
import { createTestDatabase, openFullSession, type TestDatabase } from "../../src/testing.ts";

const company = randomUUID();
const DRAFT = "https://json-schema.org/draft/2020-12/schema";
const birthday = { type: "string", title: "Compleanno", maxLength: 10 };
const first = {
  $schema: DRAFT,
  type: "object",
  properties: { birthday },
  additionalProperties: false,
};
const privateSchema = {
  ...first,
  properties: {
    ...first.properties,
    preference: { type: "string", title: "Preferenza riservata" },
  },
};
let db: TestDatabase;
let pool: pg.Pool;
let admin: pg.Client;
let owner: WebActor;
let giulia: WebActor;
let luca: WebActor;
let siteManager: WebActor;
let milano: string;
let torino: string;
let anna: string;
let paolo: string;

beforeAll(async () => {
  db = await createTestDatabase({ migrate: false });
  const migrator = await db.connect(MIGRATOR_ROLE);
  const migrations = await loadShippedMigrations();
  await migrate(migrator, migrations.slice(0, 21));
  pool = new pg.Pool({ connectionString: db.urlFor(BUSINESS_ROLE) });
  const runtime = new pg.Pool({ connectionString: db.urlFor(RUNTIME_ROLE) });
  admin = await db.connect("admin");
  const actor = async (id: string): Promise<WebActor> => ({
    kind: "user",
    id,
    credential: { kind: "web" as const, session: await openFullSession(db, id) },
  });
  const hash = async () => "hash-of-a-fixture-password";
  try {
    await withCompany(runtime, company, (c) =>
      c.query("insert into weft.companies (id,name) values ($1,'Bottega Esempio')", [company]),
    );
    const code = await issueInstallCode(runtime, company);
    owner = await actor(
      await createOwner(
        runtime,
        company,
        {
          code,
          name: "Marco",
          email: "marco@example.test",
        },
        hash,
      ),
    );
    milano = await createSite(pool, company, owner, "Milano");
    torino = await createSite(pool, company, owner, "Torino");
    const roles = await readRoles(pool, company, owner);
    const personAt = async (name: string, site: string, key: "sales" | "site_manager") => {
      const role = roles.find(({ readyKey }) => readyKey === key);
      if (!role) throw new Error("Missing role");
      const id = await createPerson(
        pool,
        company,
        owner,
        {
          name,
          email: `${name.toLowerCase()}@example.test`,
        },
        hash,
      );
      await setPersonRoles(pool, company, owner, id, [role.id]);
      await setPersonSites(pool, company, owner, id, [site]);
      return actor(id);
    };
    giulia = await personAt("Giulia", milano, "sales");
    luca = await personAt("Luca", torino, "sales");
    siteManager = await personAt("Paolo", milano, "site_manager");
    anna = await createContact(pool, company, giulia, {
      kind: "person",
      name: "Anna Bianchi",
      siteId: milano,
    });
    paolo = await createContact(pool, company, luca, {
      kind: "person",
      name: "Paolo Bianchi",
      siteId: torino,
    });
    await migrate(migrator, migrations);
  } finally {
    await runtime.end();
  }
});

afterAll(async () => {
  await pool?.end();
  await admin?.end();
  await db?.drop();
});

const publish = (schema: unknown, access = "team", who = owner) =>
  publishContactFields(pool, company, who, JSON.stringify(schema), access);
const settings = (who = owner) => readContactCustomSettings(pool, company, who);
const read = (contact = anna, who = owner) => readContactCustomFields(pool, company, who, contact);
const history = (contact = anna, who = owner) =>
  readRecordHistory(pool, company, who, "contact", contact);
const undo = (contact: string, fact: string, who = owner) =>
  undoHistory(pool, company, who, "contact", contact, fact);
const set = (contact: string, field: string, value: string | null, who = giulia, access = "team") =>
  setContactCustomValue(pool, company, who, contact, field, access, value);

async function field(key: string) {
  const definition = (await read())?.fields.find((d) => d.key === key);
  if (!definition) throw new Error("Missing custom field");
  return definition;
}

async function fact(contact: string, action: string, who = owner) {
  const event = (await history(contact, who))?.rows.find(
    (row) => row.action === action && row.outcome === "succeeded",
  );
  if (!event) throw new Error("Missing custom action fact");
  return event;
}

it("publishes additive fields on existing contacts and keeps their values pinned", async () => {
  expect(await read()).toBeNull();
  for (const actor of [giulia, siteManager]) {
    expect(await settings(actor)).toBeNull();
    await expect(publish(first, "team", actor)).rejects.toMatchObject({ reason: "database" });
  }
  const original = await settings();
  expect(original).toMatchObject({
    version: 0,
    preview: {
      owner: { team: true, owner: true },
      sales: { team: true, owner: false },
    },
  });
  await expect(
    publish({ ...first, properties: { birthday, invalid: { type: "string", enum: [] } } }),
  ).rejects.toEqual(new RecordInputError("schema"));
  expect(await read()).toBeNull();
  expect(await settings()).toEqual(original);
  await publishContactFields(pool, company, owner, JSON.stringify(first), "team", 0);
  // Even an otherwise additive superset is a conflict when the base changed.
  await expect(
    publishContactFields(pool, company, owner, JSON.stringify(privateSchema), "owner", 0),
  ).rejects.toEqual(new RecordInputError("conflict"));
  expect((await settings())?.version).toBe(1);
  const added = await field("birthday");
  expect(added).toMatchObject({ label: "Compleanno", value: null, edit: true, access: "team" });
  await set(anna, added.id, '"2000-05-08"');
  expect((await read(anna, giulia))?.fields).toEqual([{ ...added, value: '"2000-05-08"' }]);
  const pin = async () =>
    (
      await admin.query(
        `select v.version, cv.version_id as id
       from weft.contact_custom_values cv join weft.record_type_versions v on v.id = cv.version_id
      where cv.contact_id = $1 and cv.field_id = $2`,
        [anna, added.id],
      )
    ).rows;
  const before = await pin();
  expect(before).toEqual([{ version: 1, id: before[0]?.id }]);
  await publish(privateSchema, "owner");
  await set(anna, added.id, '"2001-06-09"');
  expect(await pin()).toEqual(before);
  expect((await read(anna, giulia))?.fields).toEqual([{ ...added, value: '"2001-06-09"' }]);
  await expect(set(anna, added.id, '"2001-06-09-extra"')).rejects.toEqual(
    new RecordInputError("data"),
  );
  await expect(set(anna, added.id, "1e1000")).rejects.toEqual(new RecordInputError("json"));

  const desired = {
    ...privateSchema,
    properties: { ...privateSchema.properties, extra: { type: "string" } },
  };
  for (const actor of [giulia, siteManager]) {
    await expect(publish(desired, "team", actor)).rejects.toMatchObject({ reason: "database" });
  }
  for (const schema of [
    first,
    { ...privateSchema, required: ["birthday"] },
    {
      ...privateSchema,
      properties: { ...privateSchema.properties, birthday: { ...birthday, maxLength: 9 } },
    },
  ]) {
    await expect(publish(schema)).rejects.toEqual(new RecordInputError("non_additive"));
  }
  const retained = await settings();
  expect(JSON.parse(retained?.schema ?? "{}")).toEqual(privateSchema);
  expect(retained?.privateKeys).toEqual(["preference"]);
  const type = (
    await admin.query<{ id: string }>("select id from weft.record_types where contact_custom")
  ).rows[0];
  expect(type?.id).toBeDefined();
  expect(await readRecordTypes(pool, company, owner, type?.id)).toBeNull();
  expect((await readRecordTypes(pool, company, owner))?.types).toEqual([]);
});

it("applies contact and field visibility to values, history, shares and denied writes", async () => {
  const team = await field("birthday");
  const privateField = await field("preference");
  await set(anna, privateField.id, '"Solo titolare"', owner, "owner");
  await set(paolo, team.id, '"2002-07-10"', luca);
  const source = await fact(anna, "core.contact.private_custom_value_changed");
  expect(source.custom).toEqual({ label: "Preferenza riservata", value: '"Solo titolare"' });
  expect(await read(anna, luca)).toBeNull();
  expect(await history(anna, luca)).toBeNull();
  expect(await read(randomUUID(), luca)).toBeNull();
  for (const target of [anna, randomUUID()]) {
    await expect(set(target, team.id, '"2003-08-11"', luca)).rejects.toMatchObject({
      reason: "database",
    });
    await expect(undo(target, source.id, luca)).rejects.toMatchObject({ reason: "database" });
  }
  for (const who of [giulia, siteManager]) {
    expect((await read(anna, who))?.fields.map(({ key }) => key)).toEqual(["birthday"]);
    const replies = await Promise.all([
      read(anna, who),
      history(anna, who),
      settings(who),
      readRecordTypes(pool, company, who),
      personRights(pool, company, who, anna, "export"),
      searchContactIndex(pool, company, who, privateField.id, '"Solo titolare"'),
      set(anna, privateField.id, '"Nascosto"', who, "owner").catch((error: Error) => error.message),
    ]);
    expect(JSON.stringify(replies)).not.toMatch(/Preferenza riservata|Solo titolare/);
    expect((await history(anna, who))?.rows.some(({ id }) => id === source.id)).toBe(false);
    for (const id of [privateField.id, randomUUID()]) {
      await expect(set(anna, id, '"Nascosto"', who, "team")).rejects.toMatchObject({
        reason: "database",
      });
      await expect(set(anna, id, '"Nascosto"', who, "owner")).rejects.toMatchObject({
        reason: "database",
      });
    }
    await expect(undo(anna, source.id, who)).rejects.toMatchObject({ reason: "database" });
  }
  const share = await admin.query<{ id: string }>(
    "insert into weft.record_shares(company_id,resource,record_id,user_id) values ($1,'contact',$2,$3) returning id",
    [company, anna, luca.id],
  );
  expect((await read(anna, luca))?.fields.map(({ key, value }) => [key, value])).toEqual([
    ["birthday", '"2001-06-09"'],
  ]);
  await admin.query("delete from weft.record_shares where id=$1", [share.rows[0]?.id]);
  await setPersonSites(pool, company, owner, giulia.id, [torino]);
  try {
    expect(await read(anna, giulia)).toBeNull();
    await expect(set(anna, team.id, '"2004-01-01"')).rejects.toMatchObject({ reason: "database" });
  } finally {
    await setPersonSites(pool, company, owner, giulia.id, [milano]);
  }
  expect((await field("preference")).value).toBe('"Solo titolare"');
  expect((await field("birthday")).value).toBe('"2001-06-09"');
  const probe = await checkContactDuplicates(pool, company, luca, { name: "Solo titolare" });
  expect(probe).toMatchObject({ seen: [], elsewhere: null });
  const setWriteOnly = (value: boolean) =>
    admin.query(
      "update weft_meta.resource_fields set write_only=$1 where resource='contact' and field='private_custom_fields'",
      [value],
    );
  await setWriteOnly(true);
  try {
    expect((await settings())?.preview.owner.owner).toBe(false);
    expect((await read())?.fields.map(({ key }) => key)).toEqual(["birthday"]);
    expect((await history())?.rows.some(({ id }) => id === source.id)).toBe(false);
    await expect(undo(anna, source.id)).rejects.toMatchObject({ reason: "database" });
  } finally {
    await setWriteOnly(false);
  }
  const audit = await searchAuditActor(pool, company, owner, owner.id, "Verifica");
  expect(audit.rows.find(({ id }) => id === source.id)).toMatchObject({
    action: source.action,
    target: anna,
  });
  expect(JSON.stringify(audit)).not.toContain("Solo titolare");
});

it("uses content-checked undo for edits and clears", async () => {
  const { id } = await field("birthday");
  await set(anna, id, '"2004-01-01"');
  const changed = await fact(anna, "core.contact.custom_value_changed", giulia);
  expect(changed.custom).toEqual({ label: "Compleanno", value: '"2004-01-01"' });
  expect(changed.canUndo).toBe(true);
  await set(anna, id, '"2005-01-01"');
  await expect(undo(anna, changed.id, giulia)).rejects.toMatchObject({ reason: "database" });
  expect((await field("birthday")).value).toBe('"2005-01-01"');
  await set(anna, id, '"2004-01-01"');
  await undo(anna, changed.id, giulia);
  expect((await field("birthday")).value).toBe('"2001-06-09"');
  await set(anna, id, null);
  const cleared = await fact(anna, "core.contact.custom_value_changed", giulia);
  expect(cleared.custom).toEqual({ label: "Compleanno", value: null });
  expect((await field("birthday")).value).toBeNull();
  await undo(anna, cleared.id, giulia);
  expect((await field("birthday")).value).toBe('"2001-06-09"');
});

it("keeps conflicting and hidden values on their own contacts across merge and history undo", async () => {
  const other = await createContact(pool, company, giulia, {
    kind: "person",
    name: "Anna Esempio",
    siteId: milano,
  });
  const team = await field("birthday");
  const privateField = await field("preference");
  await set(other, team.id, '"2007-01-01"');
  await set(other, privateField.id, '"Valore originale"', owner, "owner");
  const ownValues = (await read(other))?.fields;
  const survivorValues = (await read(anna))?.fields;
  const original = await fact(other, "core.contact.custom_value_changed", giulia);
  await mergeContacts(pool, company, giulia, anna, other);
  const merged = await fact(anna, "core.contact.merged");
  expect(await read(other)).toBeNull();
  expect(await history(other)).toBeNull();
  expect((await read(anna))?.fields).toEqual(survivorValues);
  await expect(undo(other, original.id)).rejects.toMatchObject({ reason: "database" });
  await undo(anna, merged.id);
  expect((await read(anna))?.fields).toEqual(survivorValues);
  expect((await read(other))?.fields).toEqual(ownValues);
  await undo(other, original.id, giulia);
  expect((await read(other, giulia))?.fields.map(({ value }) => value)).toEqual([null]);
});

it("checks the draft version under the team lock when two drafts are published together", async () => {
  const view = await settings();
  if (!view) throw new Error("Missing field settings");
  const schema = JSON.parse(view.schema);
  const blocker = await db.connect("admin");
  const pending: Promise<unknown>[] = [];
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    for (const key of ["details", "second_draft"]) {
      // The second schema is a valid superset of the first. Only the version
      // check after waiting for the first commit can stop both from succeeding.
      schema.properties[key] = { type: "string" };
      pending.push(
        publishContactFields(
          pool,
          company,
          owner,
          JSON.stringify(schema),
          "team",
          view.version,
        ).catch((error: unknown) => error),
      );
      await expect
        .poll(async () => {
          const { rows } = await admin.query(
            `select count(*)::int as waiting from pg_stat_activity where datname = current_database()
             and query = 'select weft.contact_custom_publish($1, $2, $3)' and wait_event = 'advisory'`,
          );
          return rows[0].waiting;
        })
        .toBe(pending.length);
    }
  } finally {
    await blocker.query("rollback");
    await blocker.end();
    await Promise.all(pending);
  }
  expect(await Promise.all(pending)).toEqual([undefined, new RecordInputError("conflict")]);
  const after = await settings();
  expect(after?.version).toBe(view.version + 1);
  const keys = (await read())?.fields.map(({ key }) => key);
  expect(keys).toContain("details");
  expect(keys).not.toContain("second_draft");
});

it("uses the S20 field and compact value limits at their exact boundaries", async () => {
  const view = await read();
  if (!view) throw new Error("Missing custom fields");
  const limits = (await readRecordTypes(pool, company, owner))?.limits;
  if (!limits) throw new Error("Missing record contract limits");
  const { dataBytes, fields } = limits;
  const all = { ...privateSchema.properties, details: { type: "string" } };
  const full = {
    ...all,
    ...Object.fromEntries(
      Array.from({ length: fields - Object.keys(all).length }, (_, i) => [
        `extra_${i}`,
        { type: "string" },
      ]),
    ),
  };
  await publish({ ...privateSchema, properties: full });
  expect((await read())?.fields.length).toBe(fields);
  await expect(
    publish({ ...privateSchema, properties: { ...full, overflow: { type: "string" } } }),
  ).rejects.toEqual(new RecordInputError("limit"));
  const details = await field("details");
  const exact = JSON.stringify("a".repeat(dataBytes - 2));
  await set(anna, details.id, `  ${exact}  `);
  expect((await field("details")).value).toBe(exact);
  await expect(set(anna, details.id, JSON.stringify("a".repeat(dataBytes - 1)))).rejects.toEqual(
    new RecordInputError("limit"),
  );
  expect((await field("details")).value).toBe(exact);
});

it("expires custom history values and undo with the audit body", async () => {
  const { id } = await field("birthday");
  await set(anna, id, '"2008-03-05"');
  const event = await fact(anna, "core.contact.custom_value_changed");
  await admin.query(
    "update weft.audit_content set expires_at = statement_timestamp() - interval '1 minute', created_at = statement_timestamp() - interval '1 day' where fact_id=$1",
    [event.id],
  );
  expect((await history())?.rows.find(({ id }) => id === event.id)).toMatchObject({
    canUndo: false,
  });
  expect((await history())?.rows.find(({ id }) => id === event.id)?.custom).toBeUndefined();
  await expect(undo(anna, event.id)).rejects.toMatchObject({ reason: "database" });
  await admin.query("update weft.audit_facts set occurred_at = '2000-01-01Z' where id=$1", [
    event.id,
  ]);
  const jobs = new pg.Pool({ connectionString: db.urlFor(JOBS_ROLE) });
  try {
    await runOnce(jobs, company, { stopAfterClaim: true });
    const retained = await admin.query(
      `select exists (select from weft.audit_facts where id=$1) as fact,
              exists (select from weft.audit_content where fact_id=$1) as body,
              exists (select from weft.action_attempts where id=$1) as attempt,
              exists (select from weft.team_effects where id=$1) as receipt`,
      [event.id],
    );
    expect(retained.rows).toEqual([{ fact: false, body: false, attempt: false, receipt: false }]);
    expect((await field("birthday")).value).toBe('"2008-03-05"');
  } finally {
    await jobs.end();
  }
});

it("refuses a custom field write if its session is revoked while waiting for the team lock", async () => {
  const { id, value } = await field("birthday");
  const session: WebActor = {
    kind: "user",
    id: giulia.id,
    credential: { kind: "web" as const, session: await openFullSession(db, giulia.id) },
  };
  const blocker = await db.connect("admin");
  let pending: Promise<unknown> | undefined;
  try {
    await blocker.query("begin");
    await blocker.query("select weft.lock_team($1)", [company]);
    pending = set(anna, id, '"2009-01-01"', session).catch((error: unknown) => error);
    await expect
      .poll(async () => {
        const current = await admin.query<{ waiting: boolean }>(
          `select exists (select from pg_stat_activity where datname = current_database()
          and query = 'select weft.contact_custom_write($1, $2, $3, $4) as previous'
          and wait_event = 'advisory') as waiting`,
        );
        return current.rows[0]?.waiting;
      })
      .toBe(true);
    await admin.query("delete from weft_auth.sessions where token = $1", [
      session.credential.session,
    ]);
  } finally {
    await blocker.query("rollback");
    await blocker.end();
    await pending;
  }
  expect(await pending).toMatchObject({ reason: "database" });
  expect((await field("birthday")).value).toBe(value);
});
